// 假 SQL：拦截 server.ts 里用到的几条语句，够跑通首页、转存、下载、删除
import { state } from "./state.ts";

function fakeSql() {
  state.sqlClients++;
  const fn: any = async (strings: TemplateStringsArray, ...values: any[]) => {
    if (state.hangNextQuery > 0) {
      state.hangNextQuery--;
      return new Promise(() => {}); // 永不返回：模拟休眠唤醒后失效的旧连接
    }
    if (state.failNextQuery > 0) {
      state.failNextQuery--;
      throw new Error("ERR_POSTGRES_CONNECTION_CLOSED");
    }
    const text = strings.join("?").replace(/\s+/g, " ").trim();
    if (text.startsWith("CREATE TABLE") || text.startsWith("ALTER TABLE")) return [];
    if (text.startsWith("SELECT key, value FROM site_config")) {
      const out: { key: string; value: string }[] = [];
      if (state.adminPasswordHash) out.push({ key: "admin_password", value: state.adminPasswordHash });
      for (const [k, v] of state.config) out.push({ key: k, value: v });
      return out;
    }
    if (text.startsWith("SELECT value FROM site_config")) {
      const key = text.includes("'admin_password'") ? "admin_password" : values[0];
      if (key === "admin_password") return state.adminPasswordHash ? [{ value: state.adminPasswordHash }] : [];
      return state.config.has(key) ? [{ value: state.config.get(key) }] : [];
    }
    if (text.startsWith("INSERT INTO site_config")) {
      let key: string;
      let value: any;
      if (text.includes("'debrid_provider'")) {
        key = "debrid_provider";
        value = values[0];
      } else if (text.includes("'debrid_token'")) {
        key = "debrid_token";
        value = values[0];
      } else {
        [key, value] = values;
      }
      if (key === "admin_password") state.adminPasswordHash = value;
      else state.config.set(key, value);
      return [];
    }
    if (text.startsWith("DELETE FROM site_config")) {
      if (text.includes("'debrid_provider'")) {
        state.config.delete("debrid_provider");
        state.config.delete("debrid_token");
      } else if (values[0] === "admin_password") {
        state.adminPasswordHash = null;
      } else if (values[0]) {
        state.config.delete(values[0]);
      }
      return [];
    }
    if (text.startsWith("INSERT INTO file_meta")) {
      const [id, name, mime, size] = values;
      state.inserted.push({ id, name, mime, size });
      state.files.set(id, { id, name, mime, size, created_at: new Date().toISOString(), password: null });
      return [];
    }
    if (text.startsWith("SELECT id, name, mime, size, created_at, password FROM file_meta")) {
      return [...state.files.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
    }
    if (text.startsWith("SELECT name, mime, size, created_at, password FROM file_meta WHERE id")) {
      const f = state.files.get(values[0]);
      return f ? [f] : [];
    }
    if (text.startsWith("SELECT id FROM file_meta WHERE id")) {
      const f = state.files.get(values[0]);
      return f ? [{ id: f.id }] : [];
    }
    if (text.startsWith("DELETE FROM file_meta")) {
      state.dbDeleted.push(values[0]);
      state.files.delete(values[0]);
      return [];
    }
    return [];
  };
  fn.unsafe = async () => [];
  fn.close = async () => {};
  return fn;
}

export class SQL {
  constructor(_opts?: unknown) {
    return fakeSql();
  }
}
