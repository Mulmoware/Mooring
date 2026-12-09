// 截图用：在浏览器里跑 Mooring 的界面，后端调用全部由 mockIPC 用演示数据回答，然后按 ?scene= 摆好画面。
// 参数：scene = main | onepassword | ai；lang = zh-Hans | zh-Hant | en；theme = light | dark
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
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
        return { current: "shop", databases: ["shop", "shop_archive", "analytics"] };
      case "list_schemas":
        return [
          { name: "public", tables: D.TABLES.length },
          { name: "billing", tables: 4 },
          { name: "audit", tables: 2 },
        ];
      case "completion_schema":
        return D.TABLES.map((t) => ({ schema: "public", name: t.name, columns: ["id", "created_at", "status", "amount", "customer_id"] }));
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
      case "clipboard_write":
        (window as unknown as { __clip?: string }).__clip = args.text as string;
        return null;
      case "edit_apply":
        return { status: "ok" };
      case "edit_preview":
        return [{ sql: "UPDATE ..." }];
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
} else if (scene === "respick") {
  // 查询结果：拖动行号选几行（what=rows），或点列名再 ⌘ 加选一列（what=cols）；q=single 时用单表查询（能复制为 INSERT）
  const q = params.get("q") === "single" ? "SELECT id, name, city FROM customers WHERE city = 'Hangzhou';" : lang === "en" ? D.QUERY_EN : D.QUERY;
  actions.openSqlTab("c-shop", q);
  actions.expand(metaKey("c-shop"));
  await sleep(300);
  await actions.run("tab-1", q);
  await sleep(400);
  const grid = await until(() => document.querySelector<HTMLElement>("[role=grid]"));
  const r = grid.getBoundingClientRect();
  const y = (row: number) => r.top + 33 + row * 30 + 15;
  const down = (x: number, yy: number, mod: MouseEventInit = {}) =>
    grid.dispatchEvent(new MouseEvent("mousedown", { clientX: x, clientY: yy, button: 0, bubbles: true, ...mod }));
  const up = (x: number, yy: number) => window.dispatchEvent(new MouseEvent("mouseup", { clientX: x, clientY: yy }));
  if (params.get("what") === "cols") {
    const head = r.top + 15;
    down(r.left + 44 + 60, head);
    up(r.left + 44 + 60, head);
    await sleep(100);
    down(r.left + 44 + 108 + 123 + 40, head, { metaKey: true });
    up(r.left + 44 + 108 + 123 + 40, head);
    if (params.get("hide")) {
      await sleep(200);
      byText("button", "隐藏")?.click();
    }
  } else {
    down(r.left + 20, y(1));
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: r.left + 20, clientY: y(2) }));
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: r.left + 20, clientY: y(3) }));
    up(r.left + 20, y(3));
  }
  if (params.get("copy")) {
    // ⌘C（copy=1）或 ⇧⌘C（copy=head），把复制到的文字摆在左上角看
    await sleep(200);
    grid.dispatchEvent(new KeyboardEvent("keydown", { key: "c", metaKey: true, shiftKey: params.get("copy") === "head", bubbles: true }));
    await sleep(300);
    const pre = document.createElement("pre");
    pre.textContent = (window as unknown as { __clip?: string }).__clip ?? "(nothing copied)";
    pre.style.cssText = "position:fixed;left:8px;top:8px;z-index:99;background:#fff;color:#000;font:12px monospace;padding:6px;white-space:pre;tab-size:12";
    document.body.append(pre);
  }
} else if (scene === "pickrows" || scene === "pickcol") {
  // 表数据：点行号选中多行 / 点列名选中整列，底部浮出操作栏
  actions.expand(metaKey("c-shop-stg"));
  await sleep(300);
  actions.openTableTab("c-shop-stg", "shop", "public", "customers", "data");
  const grid = await until(() => document.querySelector<HTMLElement>("[role=grid]"));
  await sleep(500);
  const r = grid.getBoundingClientRect();
  const y = (row: number) => r.top + 33 + row * 30 + 15;
  const click = (x: number, yy: number, mod: MouseEventInit = {}) =>
    grid.dispatchEvent(new MouseEvent("mousedown", { clientX: x, clientY: yy, button: 0, bubbles: true, ...mod }));
  const drag = (x0: number, y0: number, x1: number, y1: number) => {
    click(x0, y0);
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: (x0 + x1) / 2, clientY: (y0 + y1) / 2 }));
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: x1, clientY: y1 }));
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: x1, clientY: y1 }));
  };
  if (scene === "pickrows") {
    // 拖动行号选 4 行
    drag(r.left + 20, y(1), r.left + 20, y(4));
    grid.dispatchEvent(new MouseEvent("mousemove", { clientX: r.left + 20, clientY: y(6), bubbles: true }));
  } else {
    // 从 city 列名拖到 revenue
    drag(r.left + 44 + 108 + 123 + 40, r.top + 15, r.left + 44 + 108 + 123 + 123 + 138 + 40, r.top + 15);
  }
} else if (scene === "aiimport") {
  // AI 经 MCP 发起的 1Password 导入：用户在对话里选过的保险库预先打勾；再弹一个分组修改提示
  const first = D.OP_ITEMS.find((i) => i.vault === "v-stg")!;
  await sleep(500);
  await emit("ai-op-import", { vaults: [{ account: D.OP_ACCOUNTS[0].id, vault: first.vault }], group: "" });
  await emit("ai-groups-changed", { kind: "move", moves: [{ id: "c-cache", name: "sessions", from: "Shop", to: "Cache" }, { id: "c-events", name: "events", from: "Analytics", to: "Cache" }] });
} else if (scene === "ctx") {
  // 查询标签的连接 / 库选择器（展开）和补全
  actions.openSqlTab("c-shop", "SELECT *\nFROM ord", "shop", null);
  await sleep(400);
  if (params.get("complete")) {
    const ed = await until(() => document.querySelector<HTMLElement>(".cm-content"));
    ed.focus();
    document.execCommand("selectAll");
    document.execCommand("insertText", false, "SELECT *\nFROM ord");
    await sleep(300);
    ed.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, bubbles: true }));
  } else {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "K", metaKey: true, shiftKey: true }));
  }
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
} else if (scene === "submit") {
  // 改一格 → 提交 → 表格重新加载后再点一格打字（复现提交后表格空白）
  actions.expand(metaKey("c-warehouse"));
  await sleep(300);
  actions.openTableTab("c-warehouse", "warehouse", "public", "customers", "data");
  let grid = await until(() => document.querySelector<HTMLElement>("[role=grid]"));
  await sleep(500);
  let r = grid.getBoundingClientRect();
  const at = (row: number) => ({ clientX: r.left + 44 + 90 + 150 + 40, clientY: r.top + 33 + row * 30 + 15, bubbles: true });
  grid.dispatchEvent(new MouseEvent("mousedown", { ...at(1), button: 0 }));
  window.dispatchEvent(new MouseEvent("mouseup", at(1)));
  grid.focus();
  grid.dispatchEvent(new KeyboardEvent("keydown", { key: "L", bubbles: true }));
  const input = await until(() => document.querySelector<HTMLInputElement>("input[aria-label=city]"));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await sleep(300);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true }));
  await sleep(800);
  console.log("SUBMITTED", document.body.innerText.includes("customers"));
  grid = await until(() => document.querySelector<HTMLElement>("[role=grid]"));
  await sleep(300);
  if (params.get("type")) {
    r = grid.getBoundingClientRect();
    const cx = Number(params.get("x") ?? 324);
    const pt = { clientX: r.left + cx, clientY: r.top + 33 + 2 * 30 + 15, bubbles: true };
    grid.dispatchEvent(new MouseEvent("mousedown", { ...pt, button: 0 }));
    window.dispatchEvent(new MouseEvent("mouseup", pt));
    grid.focus();
    await sleep(200);
    console.log("AFTERCLICK", grid.scrollLeft);
    // 选中后把表格横向滚回最左边，选中的格子不在视野里
    if (params.get("away")) {
      grid.scrollLeft = 0;
      await sleep(200);
    }
    grid.dispatchEvent(new KeyboardEvent("keydown", { key: "t", bubbles: true }));
    await sleep(500);
    const wrap = grid.parentElement!;
    console.log("SCROLL", grid.scrollLeft, grid.scrollWidth, grid.clientWidth, "WRAP", wrap.scrollLeft, wrap.scrollTop);
  }
} else if (scene === "multi") {
  // 表数据编辑：拖动选中多格，输入一个值填进去
  actions.expand(metaKey("c-shop-stg"));
  await sleep(300);
  actions.openTableTab("c-shop-stg", "shop", "public", "customers", "data");
  const grid = await until(() => document.querySelector<HTMLElement>("[role=grid]"));
  await sleep(500);
  const r = grid.getBoundingClientRect();
  // city 列（第 3 列）第 2 行拖到第 6 行；列宽按画面估
  const at = (row: number) => ({ clientX: r.left + 44 + 90 + 150 + 40, clientY: r.top + 33 + row * 30 + 15, bubbles: true });
  grid.dispatchEvent(new MouseEvent("mousedown", { ...at(1), button: 0 }));
  window.dispatchEvent(new MouseEvent("mousemove", at(3)));
  window.dispatchEvent(new MouseEvent("mousemove", at(5)));
  window.dispatchEvent(new MouseEvent("mouseup", at(5)));
  await sleep(200);
  grid.focus();
  grid.dispatchEvent(new KeyboardEvent("keydown", { key: "L", bubbles: true }));
  await sleep(200);
  const input = await until(() => document.querySelector<HTMLInputElement>("input[aria-label=city]"));
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setValue.call(input, "London");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  if (params.get("commit")) {
    await sleep(100);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  }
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
