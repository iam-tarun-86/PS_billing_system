use tauri::{AppHandle, Manager};
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};
use serde_json::{json, Value};

/// Serialises database writes. Tauri runs commands on a thread pool, so two quick saves
/// could otherwise interleave inside db_write and leave a half-written file behind.
#[derive(Default)]
struct DbLock(Mutex<()>);

const DAILY_BACKUPS_TO_KEEP: usize = 7;
const DAILY_BACKUP_MIN_INTERVAL_SECS: u64 = 15 * 60;

fn app_dir(app: &AppHandle) -> PathBuf {
  let path = app.path().app_data_dir().unwrap_or_else(|_| PathBuf::from("."));
  let _ = fs::create_dir_all(&path);
  path
}

fn get_db_path(app: &AppHandle) -> PathBuf {
  app_dir(app).join("database.json")
}

fn get_log_path(app: &AppHandle) -> PathBuf {
  app_dir(app).join("app.log")
}

fn get_backup_dir(app: &AppHandle) -> PathBuf {
  let path = app_dir(app).join("backups");
  let _ = fs::create_dir_all(&path);
  path
}

fn get_archive_dir(app: &AppHandle) -> PathBuf {
  let path = app_dir(app).join("archives");
  let _ = fs::create_dir_all(&path);
  path
}

fn validate_period(period: &str) -> Result<(), String> {
  if period.len() < 4 || period.len() > 16 {
    return Err(format!("Invalid archive period '{}'", period));
  }
  if !period.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
    return Err(format!("Invalid archive period '{}'", period));
  }
  Ok(())
}

fn archive_file_path(dir: &Path, period: &str) -> Result<PathBuf, String> {
  validate_period(period)?;
  Ok(dir.join(format!("bills_{}.json", period)))
}

// Production logger write function with 1MB rotation limits
fn write_log_file(log_path: &PathBuf, level: &str, message: &str) {
  try_write_log(log_path, level, message);
}

fn try_write_log(log_path: &PathBuf, level: &str, message: &str) {
  if log_path.exists() {
    if let Ok(metadata) = fs::metadata(log_path) {
      if metadata.len() > 1024 * 1024 { // 1 MB rotation cap
        let old_log = log_path.with_extension("log.old");
        if old_log.exists() {
          let _ = fs::remove_file(&old_log);
        }
        let _ = fs::rename(log_path, &old_log);
      }
    }
  }

  let timestamp = chrono::Local::now().to_rfc3339();
  let log_line = format!("[{}] [{}] {}\n", timestamp, level.to_uppercase(), message);
  if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(log_path) {
    let _ = file.write_all(log_line.as_bytes());
  }
}

/// Writes contents to path so that either the whole new file or the whole old file
/// survives a power cut. The flush before the rename is the part that matters: without it
/// the rename can commit while the data is still in the OS cache, leaving a truncated
/// file that parses as nothing.
fn write_file_atomic(path: &Path, contents: &str) -> Result<(), String> {
  let stamp = chrono::Local::now().timestamp_nanos_opt().unwrap_or(0);
  let temp_path = path.with_extension(format!("tmp.{}.{}", std::process::id(), stamp));

  {
    let mut file = fs::File::create(&temp_path).map_err(|e| e.to_string())?;
    file.write_all(contents.as_bytes()).map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
  }

  if let Err(e) = fs::rename(&temp_path, path) {
    let _ = fs::remove_file(&temp_path);
    return Err(e.to_string());
  }

  Ok(())
}

/// Keeps dated copies of the database beside it: the last 7 days, plus the first write of
/// each month kept indefinitely. Called only after a write has succeeded, so the source is
/// always known-good.
fn refresh_backups(app: &AppHandle, db_path: &Path, log_path: &PathBuf) {
  let dir = get_backup_dir(app);
  let now = chrono::Local::now();

  let daily = dir.join(format!("database-{}.json", now.format("%Y-%m-%d")));
  let should_refresh_daily = match fs::metadata(&daily).and_then(|m| m.modified()) {
    Ok(modified) => SystemTime::now()
      .duration_since(modified)
      .map(|age| age >= Duration::from_secs(DAILY_BACKUP_MIN_INTERVAL_SECS))
      .unwrap_or(true),
    Err(_) => true,
  };

  if should_refresh_daily {
    if let Err(e) = fs::copy(db_path, &daily) {
      write_log_file(log_path, "error", &format!("Daily backup failed: {}", e));
      return;
    }
    prune_daily_backups(&dir, log_path);
  }

  let monthly = dir.join(format!("database-monthly-{}.json", now.format("%Y-%m")));
  if !monthly.exists() {
    if let Err(e) = fs::copy(db_path, &monthly) {
      write_log_file(log_path, "error", &format!("Monthly backup failed: {}", e));
    }
  }
}

fn prune_daily_backups(dir: &Path, log_path: &PathBuf) {
  let mut daily: Vec<PathBuf> = match fs::read_dir(dir) {
    Ok(entries) => entries
      .filter_map(|e| e.ok().map(|e| e.path()))
      .filter(|p| {
        p.file_name()
          .and_then(|n| n.to_str())
          .map(|n| n.starts_with("database-") && !n.starts_with("database-monthly-"))
          .unwrap_or(false)
      })
      .collect(),
    Err(_) => return,
  };

  if daily.len() <= DAILY_BACKUPS_TO_KEEP {
    return;
  }

  // Filenames carry an ISO date, so sorting by name sorts by age.
  daily.sort();
  let cutoff = daily.len() - DAILY_BACKUPS_TO_KEEP;
  for path in daily.iter().take(cutoff) {
    if let Err(e) = fs::remove_file(path) {
      write_log_file(log_path, "error", &format!("Could not prune {:?}: {}", path, e));
    }
  }
}

/// Newest backup that still parses, for when the live file does not.
fn newest_valid_backup(app: &AppHandle) -> Option<(PathBuf, Value)> {
  let dir = get_backup_dir(app);
  let mut candidates: Vec<PathBuf> = fs::read_dir(&dir)
    .ok()?
    .filter_map(|e| e.ok().map(|e| e.path()))
    .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("json"))
    .collect();

  // Newest first.
  candidates.sort();
  candidates.reverse();

  for path in candidates {
    if let Ok(content) = fs::read_to_string(&path) {
      if let Ok(parsed) = serde_json::from_str::<Value>(&content) {
        return Some((path, parsed));
      }
    }
  }
  None
}

// 1. Read Database Command
#[tauri::command]
fn db_read(app: AppHandle) -> Result<Value, String> {
  let db_path = get_db_path(&app);
  let log_path = get_log_path(&app);

  write_log_file(&log_path, "info", "Tauri command db_read requested");

  if !db_path.exists() {
    // Seed database from bundled seed_database.json inside compile target
    write_log_file(&log_path, "info", "Database file not found. Seeding default data...");
    let seed_data = include_str!("../seed_database.json");
    let parsed: Value = serde_json::from_str(seed_data).map_err(|e| e.to_string())?;
    write_file_atomic(&db_path, seed_data)?;
    write_log_file(&log_path, "info", "Default database seeded successfully");
    return Ok(parsed);
  }

  let content = fs::read_to_string(&db_path).map_err(|e| e.to_string())?;

  match serde_json::from_str::<Value>(&content) {
    Ok(parsed) => {
      write_log_file(&log_path, "info", "Database file loaded successfully");
      Ok(parsed)
    }
    // The live file is unreadable. Never fall through to seeding here: that would hand the
    // shop an empty product list and overwrite the real data on the next save.
    Err(parse_err) => {
      write_log_file(
        &log_path,
        "error",
        &format!("Database file is corrupt ({}). Attempting backup recovery.", parse_err),
      );

      match newest_valid_backup(&app) {
        Some((path, parsed)) => {
          let corrupt_copy = db_path.with_extension(format!(
            "corrupt.{}.json",
            chrono::Local::now().format("%Y-%m-%d_%H%M%S")
          ));
          let _ = fs::rename(&db_path, &corrupt_copy);
          write_log_file(
            &log_path,
            "error",
            &format!(
              "Recovered from backup {:?}. Corrupt file kept at {:?}.",
              path, corrupt_copy
            ),
          );
          Ok(parsed)
        }
        None => {
          write_log_file(
            &log_path,
            "error",
            "No usable backup found. Refusing to seed over live data.",
          );
          Err(format!(
            "Database file is corrupt and no usable backup was found: {}",
            parse_err
          ))
        }
      }
    }
  }
}

// 2. Write Database Command
#[tauri::command]
fn db_write(app: AppHandle, state: tauri::State<DbLock>, data: Value) -> Result<bool, String> {
  // Held for the whole write so concurrent saves queue rather than interleave.
  let _guard = state.0.lock().map_err(|e| e.to_string())?;

  let db_path = get_db_path(&app);
  let log_path = get_log_path(&app);

  write_log_file(&log_path, "info", "Tauri command db_write requested");

  // Compact, not pretty: the file is rewritten in full on every single bill.
  let content = serde_json::to_string(&data).map_err(|e| e.to_string())?;

  write_file_atomic(&db_path, &content)?;

  write_log_file(
    &log_path,
    "info",
    &format!("Database file saved successfully ({} bytes)", content.len()),
  );

  refresh_backups(&app, &db_path, &log_path);

  Ok(true)
}

// 3. Log Message Command (Renderer fallback logger)
#[tauri::command]
fn log_message(app: AppHandle, level: String, message: String) -> Result<bool, String> {
  let log_path = get_log_path(&app);
  write_log_file(&log_path, &level, &format!("[Renderer] {}", message));
  Ok(true)
}

// 4. Silent Print Spooler Command
#[tauri::command]
fn print_silent(app: AppHandle) -> Result<bool, String> {
  let log_path = get_log_path(&app);
  write_log_file(&log_path, "info", "Tauri command print_silent requested");

  if let Some(window) = app.get_webview_window("main") {
    // Triggers webview's default print method (system prints to default spooler)
    let _ = window.print();
    write_log_file(&log_path, "info", "Webview print execution spooled");
    Ok(true)
  } else {
    write_log_file(&log_path, "error", "Print failed: WebviewWindow 'main' not found");
    Err("WebviewWindow 'main' not found".to_string())
  }
}

fn list_archives_in_dir(dir: &Path) -> Result<Vec<Value>, String> {
  if !dir.exists() {
    return Ok(Vec::new());
  }
  let mut summaries: Vec<(String, Value)> = Vec::new();
  let entries = fs::read_dir(dir).map_err(|e| e.to_string())?;
  for entry in entries.filter_map(|e| e.ok()) {
    let path = entry.path();
    let name = match path.file_name().and_then(|n| n.to_str()) {
      Some(n) => n,
      None => continue,
    };
    if !name.starts_with("bills_") || !name.ends_with(".json") {
      continue;
    }
    let period_from_name = &name["bills_".len()..name.len() - ".json".len()];
    if validate_period(period_from_name).is_err() {
      continue;
    }
    let content = match fs::read_to_string(&path) {
      Ok(c) => c,
      Err(_) => continue,
    };
    let parsed: Value = match serde_json::from_str(&content) {
      Ok(v) => v,
      Err(_) => continue,
    };
    let period = parsed
      .get("period")
      .and_then(|v| v.as_str())
      .unwrap_or(period_from_name)
      .to_string();
    let count = parsed
      .get("transactions")
      .and_then(|v| v.as_array())
      .map(|a| a.len())
      .unwrap_or_else(|| parsed.get("count").and_then(|v| v.as_u64()).unwrap_or(0) as usize);
    let net_total = parsed
      .get("netTotal")
      .and_then(|v| v.as_f64())
      .unwrap_or(0.0);
    let summary = json!({
      "period": period,
      "startDate": parsed.get("startDate").and_then(|v| v.as_str()).unwrap_or(""),
      "endDate": parsed.get("endDate").and_then(|v| v.as_str()).unwrap_or(""),
      "archivedAt": parsed.get("archivedAt").and_then(|v| v.as_str()).unwrap_or(""),
      "count": count,
      "netTotal": net_total
    });
    summaries.push((period, summary));
  }
  // Newest financial year first
  summaries.sort_by(|a, b| b.0.cmp(&a.0));
  Ok(summaries.into_iter().map(|(_, v)| v).collect())
}

fn read_archive_from_dir(dir: &Path, period: &str) -> Result<Value, String> {
  let path = archive_file_path(dir, period)?;
  if !path.exists() {
    return Err(format!("Archive for period '{}' not found", period));
  }
  let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
  serde_json::from_str::<Value>(&content).map_err(|e| e.to_string())
}

fn write_archive_to_dir(dir: &Path, period: &str, data: &Value) -> Result<bool, String> {
  fs::create_dir_all(dir).map_err(|e| e.to_string())?;
  let path = archive_file_path(dir, period)?;
  let content = serde_json::to_string(data).map_err(|e| e.to_string())?;
  write_file_atomic(&path, &content)?;
  Ok(true)
}

fn merge_archive_payload(existing: Option<Value>, incoming: &Value) -> Value {
  let mut merged = incoming.clone();
  let incoming_txs = incoming
    .get("transactions")
    .and_then(|v| v.as_array())
    .cloned()
    .unwrap_or_default();

  let existing_txs = existing
    .as_ref()
    .and_then(|e| e.get("transactions"))
    .and_then(|v| v.as_array())
    .cloned()
    .unwrap_or_default();

  if existing_txs.is_empty() {
    return merged;
  }

  let incoming_ids: HashSet<String> = incoming_txs
    .iter()
    .filter_map(|tx| tx.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()))
    .collect();

  let mut combined: Vec<Value> = existing_txs
    .into_iter()
    .filter(|tx| {
      tx.get("id")
        .and_then(|v| v.as_str())
        .map(|id| !incoming_ids.contains(id))
        .unwrap_or(true)
    })
    .collect();
  combined.extend(incoming_txs);

  let sum: f64 = combined
    .iter()
    .map(|tx| tx.get("netTotal").and_then(|v| v.as_f64()).unwrap_or(0.0))
    .sum();
  let rounded_sum = (sum * 100.0).round() / 100.0;

  if let Some(obj) = merged.as_object_mut() {
    obj.insert("count".to_string(), json!(combined.len()));
    obj.insert("netTotal".to_string(), json!(rounded_sum));
    obj.insert("transactions".to_string(), Value::Array(combined));
  }
  merged
}

fn rollover_in_dirs(
  db_path: &Path,
  archive_dir: &Path,
  backup_dir: &Path,
  log_path: &PathBuf,
  period: &str,
  archive_data: &Value,
  updated_db: &Value,
) -> Result<bool, String> {
  validate_period(period)?;
  fs::create_dir_all(archive_dir).map_err(|e| e.to_string())?;
  fs::create_dir_all(backup_dir).map_err(|e| e.to_string())?;

  // 1. Always preserve a full pre-rollover snapshot before modifying any file.
  if db_path.exists() {
    let stamp = chrono::Local::now().format("%Y-%m-%d_%H%M%S");
    let pre_backup = backup_dir.join(format!("pre-rollover-{}-{}.json", period, stamp));
    fs::copy(db_path, &pre_backup)
      .map_err(|e| format!("Pre-rollover backup failed: {}", e))?;
  }

  // 2. Merge safely if an archive for this period already exists, then write atomically.
  let archive_path = archive_file_path(archive_dir, period)?;
  let existing_archive = if archive_path.exists() {
    fs::read_to_string(&archive_path)
      .ok()
      .and_then(|c| serde_json::from_str::<Value>(&c).ok())
  } else {
    None
  };
  let final_archive = merge_archive_payload(existing_archive, archive_data);
  let archive_text = serde_json::to_string(&final_archive).map_err(|e| e.to_string())?;
  write_file_atomic(&archive_path, &archive_text)?;

  // 3. Only after the archive is durably on disk, commit the trimmed live database.
  let db_text = serde_json::to_string(updated_db).map_err(|e| e.to_string())?;
  write_file_atomic(db_path, &db_text)?;

  write_log_file(
    log_path,
    "info",
    &format!(
      "Year-end rollover completed for period {} (archive {} bytes, live db {} bytes)",
      period,
      archive_text.len(),
      db_text.len()
    ),
  );
  Ok(true)
}

// 5. List Closed-Year Archives
#[tauri::command]
fn archive_list(app: AppHandle) -> Result<Vec<Value>, String> {
  let dir = get_archive_dir(&app);
  list_archives_in_dir(&dir)
}

// 6. Read One Closed-Year Archive
#[tauri::command]
fn archive_read(app: AppHandle, period: String) -> Result<Value, String> {
  let dir = get_archive_dir(&app);
  read_archive_from_dir(&dir, &period)
}

// 7. Write Updated Closed-Year Archive (for edit/delete of archived bills)
#[tauri::command]
fn archive_write(
  app: AppHandle,
  state: tauri::State<DbLock>,
  period: String,
  data: Value,
) -> Result<bool, String> {
  let _guard = state.0.lock().map_err(|e| e.to_string())?;
  let dir = get_archive_dir(&app);
  let log_path = get_log_path(&app);
  write_archive_to_dir(&dir, &period, &data)?;
  write_log_file(
    &log_path,
    "info",
    &format!("Archive '{}' updated atomically", period),
  );
  Ok(true)
}

// 8. Atomic Year-End Rollover Command
#[tauri::command]
fn archive_rollover(
  app: AppHandle,
  state: tauri::State<DbLock>,
  period: String,
  archive_data: Value,
  updated_db: Value,
) -> Result<bool, String> {
  let _guard = state.0.lock().map_err(|e| e.to_string())?;
  let db_path = get_db_path(&app);
  let archive_dir = get_archive_dir(&app);
  let backup_dir = get_backup_dir(&app);
  let log_path = get_log_path(&app);

  rollover_in_dirs(
    &db_path,
    &archive_dir,
    &backup_dir,
    &log_path,
    &period,
    &archive_data,
    &updated_db,
  )
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .manage(DbLock::default())
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      db_read,
      db_write,
      log_message,
      print_silent,
      archive_list,
      archive_read,
      archive_write,
      archive_rollover
    ])
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
  use super::*;

  fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ps_billing_test_{}_{}", name, std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
  }

  #[test]
  fn atomic_write_replaces_the_file_and_leaves_no_temp_behind() {
    let dir = scratch("atomic");
    let target = dir.join("database.json");

    write_file_atomic(&target, "{\"v\":1}").unwrap();
    assert_eq!(fs::read_to_string(&target).unwrap(), "{\"v\":1}");

    write_file_atomic(&target, "{\"v\":2}").unwrap();
    assert_eq!(fs::read_to_string(&target).unwrap(), "{\"v\":2}");

    // A failed or half-finished write must not leave scratch files in the data folder.
    let leftovers: Vec<_> = fs::read_dir(&dir)
      .unwrap()
      .filter_map(|e| e.ok())
      .filter(|e| e.file_name().to_string_lossy().contains("tmp"))
      .collect();
    assert!(leftovers.is_empty(), "temp files left behind: {:?}", leftovers);

    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn pruning_keeps_the_newest_week_and_never_touches_the_monthlies() {
    let dir = scratch("prune");
    let log = dir.join("app.log");

    // Twelve days of daily backups, plus two monthly ones that must survive.
    for day in 1..=12 {
      fs::write(dir.join(format!("database-2026-08-{:02}.json", day)), "{}").unwrap();
    }
    fs::write(dir.join("database-monthly-2026-07.json"), "{}").unwrap();
    fs::write(dir.join("database-monthly-2026-08.json"), "{}").unwrap();

    prune_daily_backups(&dir, &log);

    let mut remaining: Vec<String> = fs::read_dir(&dir)
      .unwrap()
      .filter_map(|e| e.ok())
      .map(|e| e.file_name().to_string_lossy().to_string())
      .filter(|n| n.ends_with(".json"))
      .collect();
    remaining.sort();

    let dailies: Vec<&String> = remaining.iter().filter(|n| !n.contains("monthly")).collect();
    assert_eq!(dailies.len(), DAILY_BACKUPS_TO_KEEP, "kept {:?}", dailies);
    // The seven kept must be the seven most recent, 06 through 12.
    assert_eq!(*dailies[0], "database-2026-08-06.json".to_string());
    assert_eq!(*dailies[6], "database-2026-08-12.json".to_string());

    assert!(remaining.iter().any(|n| n == "database-monthly-2026-07.json"));
    assert!(remaining.iter().any(|n| n == "database-monthly-2026-08.json"));

    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn pruning_does_nothing_when_under_the_limit() {
    let dir = scratch("under");
    let log = dir.join("app.log");
    for day in 1..=3 {
      fs::write(dir.join(format!("database-2026-08-{:02}.json", day)), "{}").unwrap();
    }

    prune_daily_backups(&dir, &log);

    let count = fs::read_dir(&dir).unwrap().filter_map(|e| e.ok()).count();
    assert_eq!(count, 3);

    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn validate_period_rejects_traversal_and_accepts_fy() {
    assert!(validate_period("2026-27").is_ok());
    assert!(validate_period("2025-26").is_ok());
    assert!(validate_period("../etc").is_err());
    assert!(validate_period("2026/27").is_err());
    assert!(validate_period("2026\\27").is_err());
    assert!(validate_period("").is_err());
    assert!(validate_period("abc").is_err());
  }

  #[test]
  fn rollover_creates_backup_writes_archive_and_merges_without_data_loss() {
    let dir = scratch("rollover");
    let db_path = dir.join("database.json");
    let archive_dir = dir.join("archives");
    let backup_dir = dir.join("backups");
    let log_path = dir.join("app.log");

    write_file_atomic(&db_path, r#"{"products":[{"code":"M47"}],"transactions":[{"id":"b1","netTotal":100}]}"#).unwrap();

    let first_archive = json!({
      "period": "2026-27",
      "startDate": "01/04/2026",
      "endDate": "31/03/2027",
      "count": 1,
      "netTotal": 100.0,
      "transactions": [{ "id": "b1", "netTotal": 100.0 }]
    });
    let trimmed_db = json!({
      "products": [{ "code": "M47" }],
      "transactions": []
    });

    rollover_in_dirs(&db_path, &archive_dir, &backup_dir, &log_path, "2026-27", &first_archive, &trimmed_db).unwrap();

    // Backup exists
    let backups: Vec<_> = fs::read_dir(&backup_dir).unwrap().filter_map(|e| e.ok()).collect();
    assert_eq!(backups.len(), 1);
    assert!(backups[0].file_name().to_string_lossy().starts_with("pre-rollover-2026-27-"));

    // Live DB trimmed
    let live: Value = serde_json::from_str(&fs::read_to_string(&db_path).unwrap()).unwrap();
    assert_eq!(live["transactions"].as_array().unwrap().len(), 0);

    // Second rollover into the same period merges without overwriting b1
    let second_archive = json!({
      "period": "2026-27",
      "startDate": "01/04/2026",
      "endDate": "31/03/2027",
      "count": 1,
      "netTotal": 50.0,
      "transactions": [{ "id": "b2", "netTotal": 50.0 }]
    });
    rollover_in_dirs(&db_path, &archive_dir, &backup_dir, &log_path, "2026-27", &second_archive, &trimmed_db).unwrap();

    let read_back = read_archive_from_dir(&archive_dir, "2026-27").unwrap();
    assert_eq!(read_back["count"], 2);
    assert_eq!(read_back["netTotal"], 150.0);
    assert_eq!(read_back["transactions"].as_array().unwrap().len(), 2);

    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn archive_list_returns_newest_first() {
    let dir = scratch("archive_list");
    write_archive_to_dir(&dir, "2025-26", &json!({
      "period": "2025-26", "startDate": "01/04/2025", "endDate": "31/03/2026",
      "count": 2, "netTotal": 200.0, "transactions": [{ "id": "1" }, { "id": "2" }]
    })).unwrap();
    write_archive_to_dir(&dir, "2026-27", &json!({
      "period": "2026-27", "startDate": "01/04/2026", "endDate": "31/03/2027",
      "count": 1, "netTotal": 500.0, "transactions": [{ "id": "3" }]
    })).unwrap();

    let list = list_archives_in_dir(&dir).unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0]["period"], "2026-27");
    assert_eq!(list[0]["count"], 1);
    assert_eq!(list[1]["period"], "2025-26");
    assert_eq!(list[1]["count"], 2);

    let _ = fs::remove_dir_all(&dir);
  }
}
