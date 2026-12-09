// 截图用：在浏览器里跑 Mooring 的界面，后端调用全部由 mockIPC 用演示数据回答，然后按 ?scene= 摆好画面。
// 参数：scene = main | onepassword | ai；lang = zh-Hans | zh-Hant | en；theme = light | dark
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import type { QueryEvent } from "@/lib/types";
import * as D from "./demo-data";

const params = new URLSearchParams(location.search);
const scene = params.get("scene") ?? "main";
const lang = params.get("lang") ?? "zh-Hans";
localStorage.clear();
localStorage.setItem("mooring.locale", lang);
localStorage.setItem("mooring.sidebar.width", "290");
// 关掉启动时的更新检查等后台动作
localStorage.setItem("mooring.update", JSON.stringify({ autoCheck: false }));

const SERVER: Record<string, string> = { postgres: "16.4", mysql: "8.0.36", redis: "Redis 7.2.5", mongo: "8.0.3" };
const results = new Map<string, (string | null)[][]>();
let seq = 0;

mockWindows("main");
mockIPC(
  async (cmd, raw) => {
    const args = (raw ?? {}) as Record<string, unknown>;
    switch (cmd) {
      case "list_connections":
        return D.CONNECTIONS;
      case "list_groups":
        return D.GROUPS;
      case "connect": {
        const c = D.CONNECTIONS.find((x) => x.id === args.id);
        return { serverVersion: SERVER[c?.engine ?? "postgres"] };
      }
      case "list_databases":
        return { current: "shop", databases: ["shop"] };
      case "list_schemas":
        return [{ name: "public", tables: D.TABLES.length }];
      case "list_tables":
        return args.schema === "public" ? D.TABLES : [];
      case "run_query": {
        const onEvent = (args.onEvent as { onmessage: (e: QueryEvent) => void }).onmessage;
        const resultId = `r${++seq}`;
        results.set(resultId, D.RESULT_ROWS);
        onEvent({ type: "started", resultId, columns: D.RESULT_COLUMNS });
        onEvent({ type: "progress", rows: D.RESULT_ROWS.length });
        return {
          resultId,
          columns: D.RESULT_COLUMNS,
          rows: D.RESULT_ROWS.length,
          truncated: false,
          elapsedMs: 38,
          affected: null,
          returnsRows: true,
        };
      }
      case "browse_table": {
        // 表数据浏览：和查询结果用同一份演示数据
        const onEvent = (args.onEvent as { onmessage: (e: QueryEvent) => void }).onmessage;
        const resultId = `r${++seq}`;
        results.set(resultId, D.RESULT_ROWS);
        onEvent({ type: "started", resultId, columns: D.RESULT_COLUMNS });
        const summary = {
          resultId,
          columns: D.RESULT_COLUMNS,
          rows: D.RESULT_ROWS.length,
          truncated: false,
          elapsedMs: 12,
          affected: null,
          returnsRows: true,
        };
        return { summary, sql: 'SELECT * FROM "public"."customers" LIMIT 100' };
      }
      case "table_structure":
        return {
          schema: "public",
          name: args.table,
          kind: "table",
          comment: null,
          columns: D.RESULT_COLUMNS.map((c, i) => ({
            name: c.name, typeName: c.typeName, notNull: i === 0, default: null, comment: null, pk: i === 0, fk: false, indexed: i === 0,
          })),
          indexes: [],
          references: [],
          referencedBy: [],
          stats: {},
          ddl: "",
          ddlLines: [],
        };
      case "estimate_rows":
        return 48210;
      case "fetch_rows": {
        const rows = results.get(args.resultId as string) ?? [];
        const offset = args.offset as number;
        return rows.slice(offset, offset + (args.limit as number));
      }
      case "fetch_row":
        return results.get(args.resultId as string)?.[args.index as number] ?? [];
      case "history_list":
        return { total: 0, matched: 0, items: [] };
      case "op_status":
        return { path: "/opt/homebrew/bin/op", version: "2.30.3" };
      case "op_accounts":
        return D.OP_ACCOUNTS;
      case "op_items":
        return D.OP_ITEMS;
      case "op_item_engines":
        return D.OP_ENGINES;
      case "op_linked_vaults":
        return [{ account: "acc-1", vault: "v-prod", vaultName: "Production", group: "Shop", persist: false }];
      case "op_sync_vaults":
        return [];
      case "ai_overview":
        return D.AI_OVERVIEW;
      case "ai_rules":
        return D.AI_RULES;
      case "app_memory":
        return { total: 182e6, main: 61e6, webview: 121e6, webviewProcesses: 3, results: 2e6, resultSets: 1, connections: 1 };
      case "app_info":
        return { version: "0.3.0", built: "", os: "macos", arch: "aarch64" };
      default:
        return null;
    }
  },
  { shouldMockEvents: true },
);

await import("/src/main.tsx");
const { actions, metaKey } = await import("@/store");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(get: () => T | null | undefined, timeout = 5000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = get();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error("timeout");
    await sleep(50);
  }
}
const byText = (sel: string, text: string) =>
  [...document.querySelectorAll<HTMLElement>(sel)].find((el) => el.textContent?.includes(text)) ?? null;

await until(() => byText("span, div", "shop-prod"));

if (scene === "main") {
  actions.openSqlTab("c-shop", lang === "en" ? D.QUERY_EN : D.QUERY);
  actions.expand(metaKey("c-shop"));
  await sleep(300);
  await actions.run("tab-1", lang === "en" ? D.QUERY_EN : D.QUERY);
} else if (scene === "find") {
  // 表数据浏览里的查找栏（⌘F）
  actions.expand(metaKey("c-shop"));
  actions.openTableTab("c-shop", "shop", "public", "customers", "data");
  await until(() => document.querySelector("[role=grid]"));
  await sleep(300);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true }));
  const input = await until(() => document.querySelector<HTMLInputElement>('[role=search] input'));
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setValue.call(input, params.get("q") ?? "chen");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(400);
  for (let i = 0; i < Number(params.get("next") ?? 2); i++) {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "g", metaKey: true, bubbles: true }));
    await sleep(100);
  }
  if (params.get("only")) (await until(() => byText("[role=search] button", lang === "en" ? "Matching rows" : "只看匹配行"))).click();
} else if (scene === "onepassword") {
  actions.openDialog();
  (await until(() => byText("button", "1Password"))).click();
  await until(() => byText("div, span", "search-index"));
} else if (scene === "ai") {
  actions.openSettings("ai");
  // shop-prod 那一行的「规则」按钮
  const btn = await until(() =>
    [...document.querySelectorAll<HTMLElement>('button[aria-expanded="false"]')].find(
      (b) => b.parentElement?.textContent?.includes("shop-prod") && (b.textContent ?? "").length < 16,
    ),
  );
  btn.click();
  await until(() => byText("span, div", "shipping_address"));
  // 滚到「允许访问的连接」，让规则露出来
  const section = btn.closest("section");
  section?.scrollIntoView({ block: "start" });
  let scroller = section?.parentElement ?? null;
  while (scroller && scroller.scrollHeight <= scroller.clientHeight) scroller = scroller.parentElement;
  scroller?.scrollBy(0, -28);
}
(document.activeElement as HTMLElement | null)?.blur();
await sleep(600);
document.body.dataset.ready = "1";
