import { useMemo, useState } from "react";
import { XIcon } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { api, toAppError } from "@/lib/api";
import { useT, type T } from "@/i18n";
import { errorText } from "@/lib/errors";
import { ENV_COLOR, ENV_ORDER, envHint, envLabel } from "@/lib/env";
import type { ConnectionConfig, Engine, Env, SslMode } from "@/lib/types";
import { serverLabel } from "@/lib/engine";
import { EngineIcon } from "@/components/EngineIcon";
import { actions, useStore } from "@/store";
import { DEFAULT_PORT, PARAM_NOTE, buildUri, parseUri, type ParsedUri } from "./uri";

const KINDS: { id: Engine | "mongo"; label: string; enabled: boolean }[] = [
  { id: "postgres", label: "PostgreSQL", enabled: true },
  { id: "mysql", label: "MySQL", enabled: true },
  { id: "redis", label: "Redis / Valkey", enabled: true },
  { id: "mongo", label: "MongoDB", enabled: false },
];

/** 切换数据库类型时，还是上一种类型默认值的字段换成新类型的默认值 */
const DEFAULTS: Record<Engine, { user: string; database: string; sslMode: SslMode }> = {
  postgres: { user: "postgres", database: "postgres", sslMode: "prefer" },
  mysql: { user: "root", database: "", sslMode: "disable" },
  redis: { user: "", database: "0", sslMode: "disable" },
};

const NEW_GROUP = "__new__";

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
}

const initialForm = (groups: string[], t: T): Form => ({
  engine: "postgres",
  name: "",
  group: groups[0] ?? t("group.default"),
  newGroup: "",
  env: "local",
  host: "localhost",
  port: "5432",
  user: "postgres",
  password: "",
  database: "postgres",
  sslMode: "prefer",
  connectTimeout: "10",
  queryTimeout: "30",
  maxRows: "1000",
  readOnly: false,
  readOnlyTouched: false,
  params: [],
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
  const groups = useMemo(() => (storeGroups.length ? storeGroups : [t("group.default")]), [storeGroups, t]);

  const [form, setForm] = useState<Form>(() => ({ ...initialForm(groups, t), group: presetGroup ?? groups[0] }));
  const [tab, setTab] = useState("basic");
  const [inputMode, setInputMode] = useState<"form" | "uri">("form");
  const [uri, setUri] = useState("");
  const [test, setTest] = useState<TestState>({ kind: "idle" });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  const up = (patch: Partial<Form>) => {
    setForm((f) => {
      const next = { ...f, ...patch };
      // 生产环境默认只读，除非用户自己改过开关
      if (patch.env && !f.readOnlyTouched) next.readOnly = patch.env === "prod";
      return next;
    });
    setTest({ kind: "idle" });
    setSaveError("");
  };

  const pickEngine = (engine: Engine) => {
    if (engine === form.engine) return;
    const from = DEFAULTS[form.engine];
    const to = DEFAULTS[engine];
    const keep = <K extends "user" | "database" | "sslMode">(k: K) => (form[k] === from[k] ? to[k] : form[k]);
    up({
      engine,
      port: !form.port || Number(form.port) === DEFAULT_PORT[form.engine] ? String(DEFAULT_PORT[engine]) : form.port,
      user: keep("user"),
      database: keep("database"),
      sslMode: keep("sslMode"),
      params: [],
    });
    if (inputMode === "uri") setUri("");
  };

  const toUriMode = () => {
    setUri(
      buildUri({
        engine: form.engine, host: form.host, port: Number(form.port) || DEFAULT_PORT[form.engine], user: form.user,
        password: form.password, database: form.database, sslMode: form.sslMode, params: form.params,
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
        sslMode: v.sslMode ?? DEFAULTS[v.engine].sslMode,
        params: v.params,
      });
    }
  };

  const toConfig = (): ConnectionConfig => ({
    id: "",
    engine: form.engine,
    name: form.name.trim() || (form.engine === "redis" ? form.host : form.database || form.host),
    group: form.group === NEW_GROUP ? form.newGroup.trim() || t("group.default") : form.group,
    env: form.env,
    host: form.host.trim(),
    port: Number(form.port) || DEFAULT_PORT[form.engine],
    user: form.user.trim(),
    database: form.database.trim(),
    sslMode: form.sslMode,
    connectTimeout: Number(form.connectTimeout) || 10,
    queryTimeout: Number(form.queryTimeout) || 0,
    maxRows: Number(form.maxRows) || 1000,
    readOnly: form.readOnly,
    params: form.params,
  });

  const runTest = async () => {
    setTest({ kind: "busy" });
    try {
      const r = await api.testConnection({ config: toConfig(), password: form.password });
      setTest({ kind: "ok", text: t("dlg.testOk", { ms: r.elapsedMs, version: serverLabel(form.engine, r.serverVersion) }) });
    } catch (e) {
      setTest({ kind: "err", text: errorText(toAppError(e), t) });
    }
  };

  const save = async () => {
    setSaving(true);
    try {
      await actions.saveAndConnect({ config: toConfig(), password: form.password });
    } catch (e) {
      setSaveError(errorText(toAppError(e), t));
    } finally {
      setSaving(false);
    }
  };

  const inputCls =
    "h-[34px] rounded-lg border-bd bg-bg dark:bg-bg px-2.5 font-mono text-[12.5px] md:text-[12.5px] shadow-none text-tx";

  const field = (id: keyof Form, label: string, span: number, opts: { type?: string; note?: string; ph?: string } = {}) => (
    <div className="flex flex-col gap-1.5" style={{ gridColumn: `span ${span}` }}>
      <label htmlFor={`f-${id}`} className="text-xs text-mu">
        {label}
      </label>
      <Input
        id={`f-${id}`}
        type={opts.type ?? "text"}
        value={form[id] as string}
        placeholder={opts.ph}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => up({ [id]: e.target.value } as Partial<Form>)}
        className={inputCls}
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
        <DialogTitle className="m-0 text-base font-semibold">{t("dlg.title")}</DialogTitle>
        <DialogDescription className="sr-only">{t("dlg.description")}</DialogDescription>
        <div className="flex-1" />
        <DialogPrimitive.Close aria-label={t("dlg.close")} className="flex size-[30px] items-center justify-center rounded-lg text-mu hover:bg-side">
          <XIcon className="size-4" />
        </DialogPrimitive.Close>
      </div>

      <div className="flex min-h-0 flex-1">
        <div className="flex w-[190px] shrink-0 flex-col gap-1 border-r border-bd bg-dlg-side px-2.5 py-3.5">
          <div className="px-2 pb-1 text-[11px] font-semibold text-mu">{t("dlg.kind")}</div>
          {KINDS.map((k) => {
            const on = k.id === form.engine;
            return (
              <button
                key={k.id}
                type="button"
                disabled={!k.enabled}
                aria-pressed={on}
                onClick={() => k.id !== "mongo" && pickEngine(k.id)}
                className={cn(
                  "flex h-10 items-center gap-2.5 rounded-lg border px-2.5 text-left text-tx",
                  on ? "border-bd bg-surf" : "border-transparent bg-transparent",
                  !k.enabled && "opacity-55",
                )}
              >
                {k.id === "mongo" ? (
                  <span className="flex h-[22px] w-[26px] items-center justify-center rounded-md bg-ac font-mono text-[10px] font-semibold text-surf">
                    Mg
                  </span>
                ) : (
                  <EngineIcon engine={k.id} size="md" />
                )}
                <span className="flex flex-col leading-tight">
                  {k.label}
                  {!k.enabled && <span className="text-[10.5px] text-mu">{t("dlg.soon")}</span>}
                </span>
              </button>
            );
          })}
          <div className="flex-1" />
          <button
            type="button"
            onClick={toUriMode}
            className="h-[34px] rounded-lg border border-dashed border-bd bg-transparent text-mu"
          >
            {t("dlg.importUri")}
          </button>
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-4 overflow-auto px-[22px] py-[18px]">
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="f-name" className="text-xs text-mu">
                {t("dlg.name")}
              </label>
              <Input
                id="f-name"
                value={form.name}
                placeholder={form.database || form.host || "prod-payment"}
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
                  onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), up({ group: groups[0] }))}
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
              <div className="flex items-center gap-2.5">
                {seg(t("dlg.inputMode"), [["form", t("dlg.mode.form")], ["uri", t("dlg.mode.uri")]] as ["form" | "uri", string][], inputMode, (m) =>
                  m === "uri" ? toUriMode() : setInputMode("form"),
                )}
                <span className="text-xs text-mu">{t("dlg.modeSync")}</span>
              </div>

              {inputMode === "uri" ? (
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
                  {field("host", t("dlg.host"), 4)}
                  {field("port", t("dlg.port"), 2)}
                  {form.engine === "redis"
                    ? field("user", t("dlg.userAcl"), 3, { ph: "default" })
                    : field("user", t("dlg.user"), 3)}
                  {field("password", t("dlg.password"), 3, { type: "password", note: t("dlg.passwordNote") })}
                  {form.engine === "redis"
                    ? field("database", t("dlg.dbIndex"), 2, { note: t("dlg.dbIndexNote") })
                    : field("database", form.engine === "mysql" ? t("dlg.databaseOptional") : t("dlg.database"), 3)}
                </div>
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
            </TabsContent>
          </Tabs>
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
          {saving ? t("dlg.saving") : t("dlg.save")}
        </Button>
      </div>
    </DialogContent>
  );
}

function ParsedTable({ parsed, sslMode, t }: { parsed: ParsedUri; sslMode: SslMode; t: T }) {
  const rows: { k: string; v: string; c: string; note?: string }[] = [
    { k: t("uri.k.scheme"), v: parsed.scheme + "://", c: "text-kw", note: serverLabel(parsed.engine, "") },
    {
      k: t("uri.k.host"),
      v: `${parsed.host}:${parsed.port ?? DEFAULT_PORT[parsed.engine]}`,
      c: "text-tx",
      note: parsed.port ? "" : t("uri.defaultPort", { port: DEFAULT_PORT[parsed.engine] }),
    },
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
