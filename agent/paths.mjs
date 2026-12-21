import os from "node:os";
import path from "node:path";

/**
 * Matches Rust `dirs::data_dir().join("eisenhower-matrix")` so the Node Agent runtime
 * shares the exact same SQLite database and discovery file as the Tauri desktop app.
 */
export function getDataDir() {
  if (process.env.EISENHOWER_DATA_DIR?.trim()) {
    return path.resolve(process.env.EISENHOWER_DATA_DIR.trim());
  }
  const home = os.homedir();
  switch (process.platform) {
    case "darwin":
      return path.join(home, "Library", "Application Support", "eisenhower-matrix");
    case "win32": {
      const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
      return path.join(appData, "eisenhower-matrix");
    }
    default: {
      const xdg = process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
      return path.join(xdg, "eisenhower-matrix");
    }
  }
}

export function getDbPath() {
  if (process.env.EISENHOWER_DB_PATH?.trim()) {
    return path.resolve(process.env.EISENHOWER_DB_PATH.trim());
  }
  return path.join(getDataDir(), "tasks.db");
}

export function getDiscoveryPath() {
  return path.join(getDataDir(), "agent-bridge.json");
}
