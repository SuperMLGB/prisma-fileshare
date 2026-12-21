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
    if (text.startsWith("SELECT value FROM site_config")) {
      return state.adminPasswordHash ? [{ value: state.adminPasswordHash }] : [];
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
