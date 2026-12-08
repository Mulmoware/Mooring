import { useMemo, useState } from "react";
import { XIcon } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { cn, isImeKey } from "@/lib/utils";
import { api, toAppError } from "@/lib/api";
import { useT, type T } from "@/i18n";
import { errorText } from "@/lib/errors";
import { ENV_COLOR, ENV_ORDER, envHint, envLabel } from "@/lib/env";
import type { ConnectionConfig, ConnectionInfo, Engine, Env, OpPreview, OpRef, SslMode } from "@/lib/types";
import { mongoTopoLabel, serverLabel } from "@/lib/engine";
import { useGeneral } from "@/settings/general";
import { EngineIcon } from "@/components/EngineIcon";
import { actions, useStore } from "@/store";
import { OnePasswordPicker } from "./OnePasswordPicker";
import { CheckBox, KeyIcon, SyncIcon } from "./opParts";
import { DEFAULT_PORT, PARAM_NOTE, buildUri, getParam, parseUri, setParam, type ParsedUri } from "./uri";

const KINDS: { id: Engine; label: string }[] = [
  { id: "postgres", label: "PostgreSQL" },
  { id: "mysql", label: "MySQL" },
  { id: "redis", label: "Redis / Valkey" },
  { id: "mongo", label: "MongoDB" },
];

/** 生产、预发布默认二次确认写操作 */
const confirmDefault = (env: Env) => env === "prod" || env === "pre";

/** 各类型默认的 SSL 模式；切换类型时，还是上一种默认值的话换成新类型的 */
const SSL_DEFAULT: Record<Engine, SslMode> = { postgres: "prefer", mysql: "disable", redis: "disable", mongo: "disable" };

/** 用户名只给提示，不预填 */
const USER_PH: Partial<Record<Engine, string>> = { postgres: "postgres", mysql: "root", redis: "default" };
/** 用户名不填时按这个连（Redis 不填就是 default 用户，MongoDB 可以不认证，都不用补） */
const DEFAULT_USER: Partial<Record<Engine, string>> = { postgres: "postgres", mysql: "root" };
const userOf = (f: { user: string; engine: Engine }) => f.user.trim() || (DEFAULT_USER[f.engine] ?? "");

const NEW_GROUP = "__new__";

/** 1Password 连接里以条目为准、表单只读的字段 */
const LOCKED_FIELDS = new Set<string>(["host", "port", "user", "password", "database"]);

/** 主机不填时连本机 */
const DEFAULT_HOST = "localhost";
const hostOf = (f: { host: string }) => f.host.trim() || DEFAULT_HOST;

interface Form {
  engine: Engine;
  name: string;
  group: string;
  newGroup: string;
  env: Env;
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
  sslMode: SslMode;
  connectTimeout: string;
  queryTimeout: string;
  maxRows: string;
  readOnly: boolean;
  readOnlyTouched: boolean;
  params: [string, string][];
  /** MongoDB：SRV 地址 */
  srv: boolean;
  confirmWrites: boolean;
  /** 用户自己动过确认开关；没动过时跟着环境走 */
  confirmTouched: boolean;
  /** 关联的 1Password 条目：主机、端口、用户名、数据库、密码由条目提供 */
  op: OpRef | null;
}

const initialForm = (groups: string[], t: T): Form => ({
  engine: "postgres",
  name: "",
  group: groups[0] ?? t("group.default"),
  newGroup: "",
  env: "local",
  // 只作为占位提示，不填时按 localhost 连接
  host: "",
  port: "5432",
  user: "",
  password: "",
  database: "",
  sslMode: "prefer",
  connectTimeout: "10",
  queryTimeout: "30",
  maxRows: "1000",
  readOnly: false,
  readOnlyTouched: false,
  params: [],
  srv: false,
  confirmWrites: false,
  confirmTouched: false,
  op: null,
});

/** 编辑已有连接：密码留空表示不改 */
const formOf = (c: ConnectionInfo): Form => ({
  engine: c.engine ?? "postgres",
  name: c.name,
  group: c.group,
  newGroup: "",
  env: c.env,
  host: c.host,
  port: String(c.port),
  user: c.user,
  password: "",
  database: c.database,
  sslMode: c.sslMode,
  connectTimeout: String(c.connectTimeout),
  queryTimeout: String(c.queryTimeout),
  maxRows: String(c.maxRows),
  readOnly: c.readOnly,
  readOnlyTouched: true,
  params: c.params,
  srv: !!c.srv,
  confirmWrites: c.confirmWrites ?? confirmDefault(c.env),
  confirmTouched: c.confirmWrites != null,
  op: c.op ?? null,
});

type TestState = { kind: "idle" } | { kind: "busy" } | { kind: "ok"; text: string } | { kind: "err"; text: string };

export function NewConnectionDialog() {
  const open = useStore((s) => s.dialog.open);
  return (
    <Dialog open={open} onOpenChange={(o) => !o && actions.closeDialog()}>
      {open && <DialogBody />}
    </Dialog>
  );
}

function DialogBody() {
  const t = useT();
  const storeGroups = useStore((s) => s.groups);
  const presetGroup = useStore((s) => s.dialog.group);
  const editing = useStore((s) => (s.dialog.editId ? s.conns.find((c) => c.id === s.dialog.editId) : undefined));
  const confirmAll = useGeneral().confirmWrites;
  const groups = useMemo(() => {
    const list = storeGroups.length ? storeGroups : [t("group.default")];
    return editing && !list.includes(editing.group) ? [...list, editing.group] : list;
  }, [storeGroups, t, editing]);

  const [form, setForm] = useState<Form>(() =>
    editing ? formOf(editing) : { ...initialForm(groups, t), group: presetGroup ?? groups[0] },
  );
  const [tab, setTab] = useState("basic");
  const [inputMode, setInputMode] = useState<"form" | "uri">("form");
  const [uri, setUri] = useState("");
  const [test, setTest] = useState<TestState>({ kind: "idle" });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  /** 右侧显示 1Password 条目选择 */
  const [picker, setPicker] = useState(false);
  /** 刚从 1Password 填入：认不出类型、条目有没有密码（编辑已有连接时不知道，为 null） */
  const [opUnknownEngine, setOpUnknownEngine] = useState(false);
  const [opHasPassword, setOpHasPassword] = useState<boolean | null>(null);

  const up = (patch: Partial<Form>) => {
    setForm((f) => {
      const next = { ...f, ...patch };
      // 生产环境默认只读、生产和预发布默认确认写操作，除非用户自己改过开关
      if (patch.env && !f.readOnlyTouched && patch.readOnly === undefined) next.readOnly = patch.env === "prod";
      if (patch.env && !f.confirmTouched) next.confirmWrites = confirmDefault(patch.env);
      return next;
    });
    setTest({ kind: "idle" });
    setSaveError("");
  };

  const pickEngine = (engine: Engine) => {
    setOpUnknownEngine(false);
    if (engine === form.engine) return;
    up({
      engine,
      port: !form.port || Number(form.port) === DEFAULT_PORT[form.engine] ? String(DEFAULT_PORT[engine]) : form.port,
      sslMode: form.sslMode === SSL_DEFAULT[form.engine] ? SSL_DEFAULT[engine] : form.sslMode,
      params: [],
      srv: false,
    });
    if (inputMode === "uri") setUri("");
  };

  const toUriMode = () => {
    setUri(
      buildUri({
        engine: form.engine, host: hostOf(form), port: Number(form.port) || DEFAULT_PORT[form.engine], user: form.user.trim() ? form.user : userOf(form),
        password: form.password, database: form.database, sslMode: form.sslMode, params: form.params, srv: form.srv,
      }),
    );
    setInputMode("uri");
    setTab("basic");
  };

  // URI 与表单双向同步：URI 有效时立即拆进表单字段
  // 协议决定数据库类型：粘贴 mysql:// 会自动切到 MySQL
  const parsed = useMemo(() => parseUri(uri, form.engine), [uri, form.engine]);
  const onUri = (value: string) => {
    setUri(value);
    const r = parseUri(value, form.engine);
    if (r.ok) {
      const v = r.value;
      up({
        engine: v.engine, host: v.host, port: String(v.port ?? DEFAULT_PORT[v.engine]), user: v.user, database: v.database,
        ...(v.password !== null ? { password: v.password } : {}),
        sslMode: v.sslMode ?? SSL_DEFAULT[v.engine],
        params: v.params,
        srv: v.srv,
      });
    }
  };

  const toConfig = (): ConnectionConfig => ({
    id: editing?.id ?? "",
    engine: form.engine,
    name: form.name.trim() || (form.engine === "redis" ? hostOf(form) : form.database.trim() || hostOf(form)),
    group: form.group === NEW_GROUP ? form.newGroup.trim() || t("group.default") : form.group,
    env: form.env,
    host: hostOf(form),
    port: Number(form.port) || DEFAULT_PORT[form.engine],
    user: userOf(form),
    database: form.database.trim(),
    sslMode: form.sslMode,
    connectTimeout: Number(form.connectTimeout) || 10,
    queryTimeout: Number(form.queryTimeout) || 0,
    maxRows: Number(form.maxRows) || 1000,
    readOnly: form.readOnly,
    params: form.params,
    ...(form.engine === "mongo" ? { srv: form.srv } : {}),
    confirmWrites: form.confirmTouched ? form.confirmWrites : null,
    op: form.op,
  });
  // 编辑时密码留空：沿用钥匙串里的；1Password 连接的密码由条目提供
  const passwordInput = () => (form.op || (editing && !editing.op && !form.password) ? undefined : form.password);

  const fromOnePassword = (p: OpPreview) => {
    const engine = p.engine ?? form.engine;
    up({
      op: p.source,
      engine,
      host: p.host,
      port: String(p.port ?? DEFAULT_PORT[engine]),
      user: p.user,
      password: "",
      database: p.database,
      sslMode: p.sslMode ?? SSL_DEFAULT[engine],
      params: p.params,
      srv: p.srv,
      name: form.name || p.source.title,
      // 新建时按条目猜环境（生产库会默认只读、确认写操作）；编辑已有连接时保留用户选的
      // 认不出环境的远程库也默认只读，表单里能直接关掉
      ...(editing ? {} : { env: p.env, ...(form.readOnlyTouched ? {} : { readOnly: p.readOnly }) }),
    });
    setOpUnknownEngine(!p.engine);
    setOpHasPassword(p.hasPassword);
    setInputMode("form");
    setTab("basic");
    setPicker(false);
  };

  const unlinkOnePassword = () => {
    up({ op: null, password: "" });
    setOpUnknownEngine(false);
    setOpHasPassword(null);
  };

  const runTest = async () => {
    setTest({ kind: "busy" });
    try {
      const r = await api.testConnection({ config: toConfig(), password: passwordInput() });
      const version = serverLabel(form.engine, r.serverVersion) + (r.topology ? " · " + mongoTopoLabel(r.topology, t) : "");
      setTest({ kind: "ok", text: t("dlg.testOk", { ms: r.elapsedMs, version }) });
    } catch (e) {
      setTest({ kind: "err", text: errorText(toAppError(e), t) });
    }
  };

  const save = async () => {
    setSaving(true);
    try {
      await actions.saveAndConnect({ config: toConfig(), password: passwordInput() });
    } catch (e) {
      setSaveError(errorText(toAppError(e), t));
    } finally {
      setSaving(false);
    }
  };

  /** 1Password 连接：这些字段以条目为准，表单里只读 */
  const locked = !!form.op;

  const inputCls =
    "h-[34px] rounded-lg border-bd bg-bg dark:bg-bg px-2.5 font-mono text-[12.5px] md:text-[12.5px] shadow-none text-tx";

  /** MongoDB 的认证库、读偏好存在 URI 参数里 */
  const paramField = (key: string, label: string, span: number, ph: string) => (
    <div className="flex flex-col gap-1.5" style={{ gridColumn: `span ${span}` }}>
      <label htmlFor={`f-p-${key}`} className="text-xs text-mu">
        {label}
      </label>
      <Input
        id={`f-p-${key}`}
        value={getParam(form.params, key)}
        placeholder={ph}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => up({ params: setParam(form.params, key, e.target.value) })}
        className={inputCls}
      />
    </div>
  );

  /** 1Password 提供的字段：只读，虚线框加锁 */
  const lockedField = (label: string, span: number, value: React.ReactNode, note?: string, warn?: boolean) => (
    <div className="flex flex-col gap-1.5" style={{ gridColumn: `span ${span}` }}>
      <span className="flex items-center gap-[5px] text-xs text-mu">
        {label}
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" role="img" aria-label={t("op.readOnly")}>
          <rect x="5" y="11" width="14" height="10" rx="2" />
          <path d="M8 11V7a4 4 0 0 1 8 0v4" />
        </svg>
      </span>
      <div
        className={cn(
          "flex h-[34px] items-center gap-2 overflow-hidden rounded-lg border border-dashed bg-side px-2.5 font-mono text-[12.5px] whitespace-nowrap",
          warn ? "border-warn" : "border-bd",
        )}
      >
        {value}
      </div>
      {note && <span className={cn("text-[11px]", warn ? "text-warn-text" : "text-mu")}>{note}</span>}
    </div>
  );

  const field = (id: keyof Form, label: string, span: number, opts: { type?: string; note?: string; ph?: string; disabled?: boolean } = {}) =>
    locked && LOCKED_FIELDS.has(id) ? (
      id === "password" ? (
        lockedField(
          label,
          span,
          <span className="flex items-center gap-2 font-sans text-mu">
            <KeyIcon className="text-kw" />
            {opHasPassword === false ? t("op.passwordNone") : t("op.password")}
          </span>,
          opHasPassword === false ? t("op.passwordNoneNote") : form.op?.persist ? t("op.passwordSaved") : t("op.passwordNote"),
          opHasPassword === false,
        )
      ) : (
        lockedField(label, span, <span className="truncate text-tx">{(form[id] as string) || "—"}</span>, opts.note)
      )
    ) : (
    <div className="flex flex-col gap-1.5" style={{ gridColumn: `span ${span}` }}>
      <label htmlFor={`f-${id}`} className="text-xs text-mu">
        {label}
      </label>
      <Input
        id={`f-${id}`}
        type={opts.type ?? "text"}
        value={form[id] as string}
        placeholder={opts.ph}
        disabled={opts.disabled}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => up({ [id]: e.target.value } as Partial<Form>)}
        className={cn(inputCls, opts.disabled && "opacity-50")}
      />
      {opts.note && <span className="text-[11px] text-mu">{opts.note}</span>}
    </div>
    );

  const seg = <T extends string>(label: string, items: [T, string][], value: T, onPick: (v: T) => void) => (
    <div className="flex items-center gap-2.5">
      <span className="text-xs text-mu">{label}</span>
      <div role="group" aria-label={label} className="flex rounded-[9px] border border-bd bg-side p-[3px]">
        {items.map(([id, text]) => (
          <button
            key={id}
            type="button"
            aria-pressed={id === value}
            onClick={() => onPick(id)}
            className={cn(
              "h-[26px] rounded-md px-3",
              id === value ? "bg-surf font-semibold text-tx" : "bg-transparent text-mu",
            )}
          >
            {text}
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <DialogContent
      showCloseButton={false}
      style={{ backdropFilter: "var(--dlg-blur)", WebkitBackdropFilter: "var(--dlg-blur)" }}
      className="flex h-[700px] max-h-[calc(100vh-40px)] w-[860px] max-w-[calc(100vw-40px)] flex-col gap-0 overflow-hidden rounded-[14px] border-bd bg-dlg p-0 text-[13px] text-tx shadow-[0_30px_80px_rgba(0,0,0,.35)] sm:max-w-[860px]"
    >
      <div className="flex h-14 shrink-0 items-center border-b border-bd px-5">
        <DialogTitle className="m-0 text-base font-semibold">{editing ? t("dlg.editTitle") : t("dlg.title")}</DialogTitle>
        <DialogDescription className="sr-only">{t("dlg.description")}</DialogDescription>
        <div className="flex-1" />
        <DialogPrimitive.Close aria-label={t("dlg.close")} className="flex size-[30px] items-center justify-center rounded-lg text-mu hover:bg-side">
          <XIcon className="size-4" />
        </DialogPrimitive.Close>
      </div>

      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 w-[190px] shrink-0 flex-col gap-1 overflow-y-auto border-r border-bd bg-dlg-side px-2.5 py-3.5">
          <div className={cn("px-2 pb-1 text-[11px] font-semibold", opUnknownEngine ? "text-warn-text" : "text-mu")}>{t("dlg.kind")}</div>
          {/* 1Password 条目认不出类型时，用虚线框提示在这里选 */}
          <div className={cn("flex flex-col gap-1 rounded-[10px]", opUnknownEngine && "border-[1.5px] border-dashed border-warn p-1")}>
          {KINDS.map((k) => {
            const on = k.id === form.engine;
            return (
              <button
                key={k.id}
                type="button"
                // 编辑已有连接时不能换数据库类型
                disabled={!!editing && !on}
                aria-pressed={on}
                onClick={() => pickEngine(k.id)}
                className={cn(
                  "flex h-10 items-center gap-2.5 rounded-lg border px-2.5 text-left text-tx",
                  on ? "border-bd bg-surf" : "border-transparent bg-transparent",
                  !!editing && !on && "opacity-55",
                )}
              >
                <EngineIcon engine={k.id} size="md" />
                <span className="leading-tight">{k.label}</span>
              </button>
            );
          })}
          </div>
          <div className="flex-1" />
          {!form.op && (
            <button
              type="button"
              onClick={() => {
                setPicker(false);
                toUriMode();
              }}
              className="h-[34px] rounded-lg border border-dashed border-bd bg-transparent text-mu"
            >
              {t("dlg.importUri")}
            </button>
          )}
          <button
            type="button"
            aria-pressed={picker}
            onClick={() => setPicker((v) => !v)}
            className={cn("h-[34px] rounded-lg border border-dashed border-bd bg-transparent text-mu", picker && "border-ac text-tx")}
          >
            {t("dlg.fromOp")}
          </button>
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-4 overflow-auto px-[22px] py-[18px]">
          {picker ? (
            <OnePasswordPicker onPick={fromOnePassword} onCancel={() => setPicker(false)} />
          ) : (
          <>
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="f-name" className="text-xs text-mu">
                {t("dlg.name")}
              </label>
              <Input
                id="f-name"
                value={form.name}
                placeholder={form.database || hostOf(form)}
                onChange={(e) => up({ name: e.target.value })}
                className={cn(inputCls, "font-sans text-[13px] md:text-[13px]")}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-xs text-mu">{t("dlg.group")}</label>
              {form.group === NEW_GROUP ? (
                <Input
                  autoFocus
                  value={form.newGroup}
                  placeholder={t("dlg.newGroupPh")}
                  onChange={(e) => up({ newGroup: e.target.value })}
                  onKeyDown={(e) => !isImeKey(e) && e.key === "Escape" && (e.stopPropagation(), up({ group: groups[0] }))}
                  className={cn(inputCls, "font-sans text-[13px] md:text-[13px]")}
                />
              ) : (
                <Select value={form.group} onValueChange={(v) => up({ group: v })}>
                  <SelectTrigger className="h-[34px]! w-full rounded-lg border-bd bg-bg dark:bg-bg text-[13px] shadow-none">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="border-bd bg-menu text-[13px] backdrop-blur-[24px] backdrop-saturate-[1.3]">
                    {groups.map((g) => (
                      <SelectItem key={g} value={g}>
                        {g}
                      </SelectItem>
                    ))}
                    <SelectItem value={NEW_GROUP}>{t("dlg.newGroup")}</SelectItem>
                  </SelectContent>
                </Select>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <span className="text-xs text-mu">{t("dlg.env")}</span>
            <div className="flex flex-wrap gap-2">
              {ENV_ORDER.map((e) => {
                const on = e === form.env;
                return (
                  <button
                    key={e}
                    type="button"
                    aria-pressed={on}
                    onClick={() => up({ env: e })}
                    className={cn(
                      "flex h-8 items-center gap-[7px] rounded-lg border px-3 text-tx",
                      on ? "border-ac bg-ac-soft font-semibold" : "border-bd bg-transparent",
                    )}
                  >
                    <span className="size-[9px] rounded-full" style={{ background: ENV_COLOR[e] }} />
                    {envLabel(e, t)}
                  </button>
                );
              })}
            </div>
            <span className="text-xs text-mu">{envHint(form.env, t)}</span>
          </div>

          <Tabs value={tab} onValueChange={setTab} className="gap-4">
            <TabsList variant="line" className="h-auto! w-full justify-start gap-1 rounded-none border-b border-bd p-0">
              {(
                [
                  ["basic", t("dlg.tab.basic")],
                  ["ssh", t("dlg.tab.ssh")],
                  ["tls", t("dlg.tab.tls")],
                  ["adv", t("dlg.tab.adv")],
                ] as const
              ).map(([id, label]) => (
                <TabsTrigger
                  key={id}
                  value={id}
                  className="-mb-px h-[34px] flex-none rounded-none border-0 border-b-2 border-transparent px-3 text-[13px] font-normal text-mu after:hidden data-[state=active]:border-ac data-[state=active]:font-semibold data-[state=active]:text-tx dark:data-[state=active]:border-ac"
                >
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>

            <TabsContent value="basic" className="flex flex-col gap-4">
              {form.op ? (
                <>
                <section aria-label={t("op.linkedLabel")} className="flex flex-col gap-2 rounded-[10px] border border-kw/35 bg-kw-soft px-3.5 py-2.5">
                  <div className="flex items-center gap-2">
                    <KeyIcon size={15} className="text-kw" />
                    <span className="min-w-0 truncate">
                      {t("op.from")}
                      <b className="font-mono font-semibold">{form.op.title}</b> · {form.op.vaultName}
                    </span>
                    {form.op.linkedVault && (
                      <span className="flex shrink-0 items-center gap-1 rounded-[5px] bg-surf px-[7px] py-px text-[11.5px] text-kw">
                        <SyncIcon size={11} />
                        {t("op.viaVault")}
                      </span>
                    )}
                    <div className="flex-1" />
                    <button type="button" onClick={unlinkOnePassword} className="shrink-0 text-[12.5px] text-kw underline underline-offset-2">
                      {t("op.unlink")}
                    </button>
                  </div>
                  <span className="text-xs leading-normal text-mu">{t("op.linkedNote")}</span>
                  <CheckBox
                    className="self-start"
                    on={!!form.op.persist}
                    onChange={(v) => form.op && up({ op: { ...form.op, persist: v } })}
                    label={t("op.persist")}
                  />
                  {form.op.persist &&
                    (form.env === "prod" ? (
                      <div role="alert" className="flex items-start gap-2 rounded-lg border border-prod bg-prod-soft px-2.5 py-2 text-[12.5px] leading-normal text-prod">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden className="mt-px shrink-0">
                          <path d="M12 3l10 18H2z" />
                          <path d="M12 10v4M12 17.5h.01" />
                        </svg>
                        <span>
                          <b>{t("op.persistProdTitle")}</b>
                          {t("op.persistProd")}
                        </span>
                      </div>
                    ) : (
                      <span className="pl-[21px] text-xs text-warn-text">{t("op.persistWarn")}</span>
                    ))}
                </section>
                {(opUnknownEngine || opHasPassword === false) && (
                  <div className="flex items-center gap-2 rounded-lg bg-warn-soft px-3 py-2 text-[12.5px] text-warn-text">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden className="shrink-0">
                      <circle cx="12" cy="12" r="9" />
                      <path d="M12 8v5M12 16h.01" />
                    </svg>
                    {opUnknownEngine ? t("op.pickEngine") : t("op.noPassword")}
                  </div>
                )}
                </>
              ) : (
              <div className="flex items-center gap-2.5">
                {seg(t("dlg.inputMode"), [["form", t("dlg.mode.form")], ["uri", t("dlg.mode.uri")]] as ["form" | "uri", string][], inputMode, (m) =>
                  m === "uri" ? toUriMode() : setInputMode("form"),
                )}
                <span className="text-xs text-mu">{t("dlg.modeSync")}</span>
              </div>
              )}

              {inputMode === "uri" && !form.op ? (
                <div className="flex flex-col gap-2">
                  <label htmlFor="f-uri" className="text-xs text-mu">
                    {t("dlg.uriLabel")}
                  </label>
                  <Input
                    id="f-uri"
                    value={uri}
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(e) => onUri(e.target.value)}
                    className={cn(inputCls, "h-[38px]", !parsed.ok && uri.trim() && (parsed.otherKind ? "border-warn" : "border-prod"))}
                  />
                  {!parsed.ok ? (
                    <div
                      className={cn(
                        "rounded-lg px-3 py-2 text-[12.5px]",
                        parsed.otherKind ? "bg-warn-soft text-warn-text" : "bg-prod-soft text-prod",
                      )}
                    >
                      {t(parsed.error, parsed.params)}
                    </div>
                  ) : (
                    <>
                      <ParsedTable parsed={parsed.value} sslMode={form.sslMode} t={t} />
                      <span className="text-[11.5px] text-mu">
                        {t("dlg.uriNote")}
                      </span>
                    </>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-6 gap-3">
                  {form.engine === "mongo" && form.srv ? (
                    field("host", t("dlg.srvHost"), 6, { note: t("dlg.srvHostNote"), ph: "cluster0.example.mongodb.net", disabled: locked })
                  ) : (
                    <>
                      {field("host", t("dlg.host"), 4, { ph: DEFAULT_HOST, disabled: locked, ...(form.engine === "mongo" ? { note: t("dlg.hostsNote") } : {}) })}
                      {field("port", t("dlg.port"), 2, { disabled: locked || (form.engine === "mongo" && form.host.includes(",")) })}
                    </>
                  )}
                  {field("user", form.engine === "redis" ? t("dlg.userAcl") : t("dlg.user"), 3, { ph: USER_PH[form.engine], disabled: locked })}
                  {field("password", t("dlg.password"), 3, { type: "password", note: t("dlg.passwordNote"), ph: editing ? t("dlg.passwordKeep") : undefined })}
                  {form.engine === "mongo" ? (
                    <>
                      {paramField("authSource", t("dlg.authSource"), 2, "admin")}
                      {field("database", t("dlg.defaultDb"), 2, { disabled: locked })}
                      {paramField("readPreference", t("dlg.readPref"), 2, "primary")}
                    </>
                  ) : form.engine === "redis" ? (
                    field("database", t("dlg.dbIndex"), 2, { note: t("dlg.dbIndexNote"), ph: "0", disabled: locked })
                  ) : form.engine === "postgres" ? (
                    // 不填时 PostgreSQL 连到和用户名同名的库
                    field("database", t("dlg.databaseOptional"), 3, { note: t("dlg.pgDbNote"), ph: userOf(form), disabled: locked })
                  ) : (
                    field("database", t("dlg.databaseOptional"), 3, { disabled: locked })
                  )}
                </div>
              )}
              {inputMode === "form" &&
                form.engine === "mongo" &&
                seg(t("dlg.addrType"), [["std", t("dlg.addr.std")], ["srv", t("dlg.addr.srv")]] as ["std" | "srv", string][], form.srv ? "srv" : "std", (v) =>
                  // SRV（Atlas）默认加密并校验证书
                  up({ srv: v === "srv", ...(v === "srv" && form.sslMode === "disable" ? { sslMode: "verify-full" as SslMode } : {}) }),
                )}
            </TabsContent>

            <TabsContent value="ssh" className="text-mu">
              {t("dlg.sshSoon")}
            </TabsContent>

            <TabsContent value="tls" className="flex flex-col gap-3">
              {form.engine === "postgres"
                ? seg(
                    t("dlg.tlsMode"),
                    (["disable", "prefer", "require", "verify-full"] as SslMode[]).map(
                      (m) => [m, m === "disable" ? t("dlg.tls.disable") : m] as [SslMode, string],
                    ),
                    form.sslMode,
                    (m) => up({ sslMode: m }),
                  )
                : seg(
                    t("dlg.tlsMode"),
                    [
                      ["disable", t("dlg.tls.disable")],
                      ["require", t("dlg.tls.on")],
                      ["verify-full", t("dlg.tls.verify")],
                    ] as [SslMode, string][],
                    form.sslMode === "prefer" ? "require" : form.sslMode,
                    (m) => up({ sslMode: m }),
                  )}
              <span className="text-xs text-mu">
                {form.engine === "postgres" ? t("dlg.tlsNote") : t("dlg.tlsNoteOther")}
              </span>
            </TabsContent>

            <TabsContent value="adv" className="flex flex-col gap-4">
              <div className="grid grid-cols-6 gap-3">
                {field("connectTimeout", t("dlg.connectTimeout"), 2)}
                {field("queryTimeout", t("dlg.queryTimeout"), 2, { note: t("dlg.queryTimeoutNote") })}
                {form.engine !== "redis" && field("maxRows", t("dlg.maxRows"), 2)}
              </div>
              <label className="flex items-center gap-2.5">
                <Checkbox
                  checked={form.readOnly}
                  onCheckedChange={(v) => up({ readOnly: v === true, readOnlyTouched: true })}
                  className="border-bd data-[state=checked]:border-ac data-[state=checked]:bg-ac"
                />
                <span>{t("dlg.readOnly")}</span>
                <span className="text-xs text-mu">{form.env === "prod" ? t("dlg.readOnlyProd") : t("dlg.readOnlyOther")}</span>
              </label>
              <label className="flex items-center gap-2.5">
                <Checkbox
                  checked={form.confirmWrites}
                  onCheckedChange={(v) => up({ confirmWrites: v === true, confirmTouched: true })}
                  className="border-bd data-[state=checked]:border-ac data-[state=checked]:bg-ac"
                />
                <span>{t("dlg.confirmWrites")}</span>
                <span className="font-mono text-xs text-mu">{t("dlg.confirmWritesNote")}</span>
                {!confirmAll && <span className="text-xs text-warn-text">{t("dlg.confirmWritesOff")}</span>}
              </label>
            </TabsContent>
          </Tabs>
          </>
          )}
        </div>
      </div>

      <div className="flex h-16 shrink-0 items-center gap-2.5 border-t border-bd bg-dlg-side px-5">
        <Button
          variant="outline"
          onClick={runTest}
          disabled={test.kind === "busy"}
          className="h-[34px] rounded-lg border-bd bg-surf px-3.5 text-[13px] font-normal text-tx shadow-none hover:bg-sel dark:bg-surf"
        >
          {t("dlg.test")}
        </Button>
        <span
          className={cn(
            "min-w-0 flex-1 truncate",
            test.kind === "ok" ? "text-ac" : test.kind === "err" || saveError ? "text-prod" : "text-mu",
          )}
          title={test.kind === "err" ? test.text : saveError || undefined}
        >
          {saveError || (test.kind === "busy" ? t("dlg.testing") : test.kind === "ok" || test.kind === "err" ? test.text : "")}
        </span>
        <DialogPrimitive.Close asChild>
          <Button
            variant="outline"
            className="h-[34px] rounded-lg border-bd bg-transparent px-3.5 text-[13px] font-normal text-tx shadow-none hover:bg-sel dark:bg-transparent"
          >
            {t("dlg.cancel")}
          </Button>
        </DialogPrimitive.Close>
        <Button onClick={save} disabled={saving} className="h-[34px] rounded-lg bg-ac px-4 text-[13px] font-semibold text-on-ac hover:bg-ac/90">
          {saving ? t("dlg.saving") : editing ? t("dlg.saveEdit") : t("dlg.save")}
        </Button>
      </div>
    </DialogContent>
  );
}

function ParsedTable({ parsed, sslMode, t }: { parsed: ParsedUri; sslMode: SslMode; t: T }) {
  const port = DEFAULT_PORT[parsed.engine];
  const nodes = parsed.host.split(",");
  const hostRows = nodes.map((h, i) => {
    const m = /^(.*?)(?::(\d+))?$/.exec(h)!;
    const own = m[2] ? Number(m[2]) : nodes.length === 1 ? parsed.port : null;
    return {
      k: nodes.length > 1 ? t("uri.k.node", { n: i + 1 }) : t("uri.k.host"),
      v: `${m[1]}:${parsed.srv ? "—" : (own ?? port)}`,
      c: "text-tx",
      note: parsed.srv || own ? "" : t("uri.defaultPort", { port: String(port) }),
    };
  });
  const rows: { k: string; v: string; c: string; note?: string }[] = [
    { k: t("uri.k.scheme"), v: parsed.scheme + "://", c: "text-kw", note: parsed.srv ? t("uri.srvNote") : serverLabel(parsed.engine, "") },
    ...hostRows,
    { k: t("uri.k.user"), v: parsed.user || t("uri.none"), c: parsed.user ? "text-tx" : "text-mu" },
    {
      k: t("uri.k.password"),
      v: parsed.password !== null ? "•".repeat(Math.min(10, parsed.password.length)) : t("uri.none"),
      c: "text-tx",
      note: parsed.password !== null ? t("uri.passwordNote") : "",
    },
    parsed.engine === "redis"
      ? { k: t("uri.k.dbIndex"), v: parsed.database || "0", c: "text-tx" }
      : { k: t("uri.k.database"), v: parsed.database || t("uri.unspecified"), c: parsed.database ? "text-tx" : "text-mu" },
    ...parsed.params.map(([k, v]) => ({
      k: t("uri.k.param", { name: k }),
      v,
      c: "text-st",
      note: PARAM_NOTE[k] ? t(PARAM_NOTE[k]) : "",
    })),
  ];
  const tls = sslMode !== "disable";
  rows.push({
    k: t("uri.k.tls"),
    v: tls ? (sslMode === "verify-full" ? t("uri.tlsVerify") : t("uri.tlsMode", { mode: sslMode })) : t("uri.plain"),
    c: tls ? "text-ac" : "text-warn",
    note: tls ? "" : t("uri.plainNote"),
  });
  return (
    <div className="overflow-hidden rounded-[10px] border border-bd">
      <div className="border-b border-bd bg-side px-3 py-[7px] text-[11.5px] text-mu">{t("uri.parsed")}</div>
      {rows.map((r) => (
        <div key={r.k} className="grid grid-cols-[110px_1fr] gap-2.5 border-b border-line px-3 py-[7px] text-[12.5px] last:border-b-0">
          <span className="text-mu">{r.k}</span>
          <span>
            <span className={cn("font-mono", r.c)}>{r.v}</span>
            {r.note && <span className="ml-2 text-[11.5px] text-mu">{r.note}</span>}
          </span>
        </div>
      ))}
    </div>
  );
}
