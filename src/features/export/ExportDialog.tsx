import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useLocale, useT, type MessageKey } from "@/i18n";
import { api, toAppError } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatBytes, formatInt } from "@/lib/format";
import type { AppError, Column, ExportFormat, ExportPreview, ExportSource } from "@/lib/types";
import { cn } from "@/lib/utils";
import { cleanDdlText } from "@/features/table/StructureViews";
import { actions, engineOf, metaKey, useStore } from "@/store";
import { startExport } from "./jobs";
import {
  EXT,
  buildSpec,
  ddlFromColumns,
  fileBase,
  loadOptions,
  saveOptions,
  today,
  type ExportOptions,
  type ExportRequest,
  type ExportScope,
} from "./model";

const FORMATS: [ExportFormat, string][] = [
  ["csv", "CSV"],
  ["json", "JSON"],
  ["xlsx", "Excel"],
  ["sql", "SQL INSERT"],
  ["md", "Markdown"],
];

const FIELD = "h-[34px] rounded-lg border border-bd bg-bg px-2 text-tx outline-none focus:border-ac";
const pickCls = (on: boolean) => (on ? "border-ac bg-ac-soft" : "border-bd bg-transparent");

export function ExportDialog() {
  const req = useStore((s) => s.exportReq);
  return (
    <Dialog open={!!req} onOpenChange={(o) => !o && actions.closeExport()}>
      {req && <ExportBody req={req} />}
    </Dialog>
  );
}

type Opt =
  | { kind: "select"; id: string; label: MessageKey; value: string; choices: [string, string][]; set: (v: string) => void; note?: MessageKey }
  | { kind: "text"; id: string; label: MessageKey; value: string; set: (v: string) => void; note?: MessageKey }
  | { kind: "check"; id: string; label: string; on: boolean; set: (v: boolean) => void; note?: MessageKey };

function ExportBody({ req }: { req: ExportRequest }) {
  const t = useT();
  const locale = useLocale();
  const engine = engineOf(req.connId);
  const conn = useStore((s) => s.conns.find((c) => c.id === req.connId));
  const range = req.result?.range ?? null;
  const [scope, setScope] = useState<ExportScope>(
    () => req.scope ?? (range && range[1] - range[0] > 1 ? "rows" : req.result ? "result" : "table"),
  );
  const [opts, setOpts] = useState<ExportOptions>(loadOptions);
  const [dest, setDest] = useState<"file" | "clip">("file");
  const [sheet, setSheet] = useState(req.baseName);
  const [target, setTarget] = useState(req.baseName);
  const [preview, setPreview] = useState<ExportPreview | null>(null);
  const [previewError, setPreviewError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof ExportOptions>(k: K, v: ExportOptions[K]) => setOpts((o) => ({ ...o, [k]: v }));
  const fmt = opts.format;

  // 整张表时用 DDL 页的建表语句
  const tb = req.table;
  const stKey = tb ? metaKey(req.connId, tb.database, tb.schema, tb.name) : "";
  const st = useStore((s) => (stKey ? s.structures[stKey] : undefined));
  useEffect(() => {
    if (tb) void actions.loadStructure(req.connId, tb.database, tb.schema, tb.name);
  }, [req.connId, tb]);

  // 估算行数：没给时（从对象树打开）用表结构里的统计
  const estimate = tb ? (tb.estimate ?? (!tb.filters.length && st?.status === "ok" ? st.data.stats.rows : null)) : null;

  const source: ExportSource | null = useMemo(() => {
    if (scope === "table" && tb)
      return {
        kind: "table",
        connId: req.connId,
        database: tb.database,
        schema: tb.schema,
        table: tb.name,
        filters: tb.filters,
        sortColumn: tb.sortColumn,
        sortDesc: tb.sortDesc,
      };
    if (!req.result) return null;
    if (scope === "rows") return range ? { kind: "result", resultId: req.result.resultId, range } : null;
    return { kind: "result", resultId: req.result.resultId };
  }, [scope, tb, req.connId, req.result, range]);

  const columns: Column[] = preview?.columns ?? [];
  const ddl =
    fmt === "sql" && opts.ddl
      ? tb && st?.status === "ok" && target.trim() === tb.name
        ? cleanDdlText(st.data, engine)
        : columns.length
          ? ddlFromColumns(engine, target.trim() || "t", columns)
          : null
      : null;
  const spec = buildSpec(opts, { sheet: sheet.trim() || "Sheet1", table: target.trim() || "t" }, engine, ddl);
  const specKey = JSON.stringify(spec);
  const sourceKey = JSON.stringify(source);

  // 预览：改选项后稍等再取，丢掉过期的结果
  const seq = useRef(0);
  useEffect(() => {
    if (!source) {
      setPreview(null);
      return;
    }
    const n = ++seq.current;
    const timer = setTimeout(() => {
      api.exportPreview(source, spec).then(
        (p) => {
          if (n !== seq.current) return;
          setPreview(p);
          setPreviewError(null);
        },
        (e) => n === seq.current && setPreviewError(toAppError(e)),
      );
    }, 180);
    return () => clearTimeout(timer);
    // 按内容比较，避免每次渲染都重取
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey, specKey]);

  // ---- 文案 ----
  const n = (x: number) => formatInt(x, locale);
  const resultRows = req.result?.rows ?? 0;
  const rangeRows = range ? range[1] - range[0] : 0;
  const tableNote = !tb
    ? t("export.scope.tableNone")
    : [
        tb.filters.length ? t("export.scope.filtered") : null,
        estimate !== null ? t("export.scope.tableNote", { n: n(estimate) }) : t("export.scope.tableNoteUnknown"),
      ]
        .filter(Boolean)
        .join(" · ");
  const scopes: { id: ExportScope; label: string; note: string; disabled: boolean }[] = [
    { id: "result", label: t("export.scope.result"), note: req.result ? t("export.scope.resultNote", { n: n(resultRows) }) : t("export.scope.resultNone"), disabled: !req.result },
    { id: "table", label: tb ? t("export.scope.table", { name: tb.name }) : t("export.scope.tableAny"), note: tableNote, disabled: !tb },
    { id: "rows", label: t("export.scope.rows"), note: range ? t("export.scope.rowsNote", { n: n(rangeRows) }) : t("export.scope.rowsNone"), disabled: !range },
  ];

  const rowsToWrite = scope === "table" ? estimate : scope === "rows" ? rangeRows : resultRows;
  const sizeText = preview && rowsToWrite !== null && preview.bytesPerRow > 0 ? t("export.size", { size: formatBytes(Math.round(preview.bytesPerRow * rowsToWrite)) }) : "";
  const fileName = `${fileBase(req.baseName)}_${today()}.${EXT[fmt]}`;
  const clipBlocked = scope === "table" ? t("export.clipTooBig") : fmt === "xlsx" ? t("export.clipNoExcel") : null;
  const destText = dest === "file" ? `~/Downloads/${fileName}` : (clipBlocked ?? t("export.clipNote"));
  const goLabel = dest === "clip" ? t("export.copy") : scope === "table" ? t("export.goBackground") : t("export.go");
  const canGo = !!source && !busy && !(dest === "clip" && clipBlocked);

  const go = async () => {
    if (!source || !canGo) return;
    saveOptions(opts);
    if (dest === "clip") {
      actions.closeExport();
      startExport(source, spec, null);
      return;
    }
    setBusy(true);
    const path = await api.exportPickPath(fileName, EXT[fmt]).catch(() => null);
    setBusy(false);
    if (!path) return;
    actions.closeExport();
    startExport(source, spec, path);
  };

  // ---- 各格式的选项（顺序与设计稿一致） ----
  const sel = (id: string, label: MessageKey, value: string, choices: [string, string][], setV: (v: string) => void, note?: MessageKey): Opt => ({
    kind: "select", id, label, value, choices, set: setV, note,
  });
  const chk = (id: string, label: string, on: boolean, setV: (v: boolean) => void, note?: MessageKey): Opt => ({ kind: "check", id, label, on, set: setV, note });
  const OPTS: Record<ExportFormat, Opt[]> = {
    csv: [
      sel("sep", "export.opt.sep", opts.sep, [[",", t("export.sep.comma")], [";", t("export.sep.semicolon")], ["\t", "Tab"]], (v) => set("sep", v as ExportOptions["sep"])),
      sel("enc", "export.opt.encoding", opts.encoding, [["utf8-bom", t("export.enc.bom")], ["utf8", "UTF-8"], ["gbk", "GBK"]], (v) => set("encoding", v as ExportOptions["encoding"]), "export.opt.encodingNote"),
      sel("nul", "export.opt.nullAs", opts.nullAs, [["", t("export.null.empty")], ["NULL", "NULL"], ["\\N", "\\N"]], (v) => set("nullAs", v as ExportOptions["nullAs"])),
      chk("head", t("export.opt.header"), opts.header, (v) => set("header", v)),
      chk("formula", t("export.opt.safeFormulas"), opts.safeFormulas, (v) => set("safeFormulas", v), "export.opt.safeFormulasNote"),
    ],
    json: [
      sel("shape", "export.opt.shape", opts.ndjson ? "nd" : "arr", [["arr", t("export.shape.array")], ["nd", t("export.shape.ndjson")]], (v) => set("ndjson", v === "nd")),
      sel("indent", "export.opt.indent", opts.indent ? "2" : "0", [["2", t("export.indent.two")], ["0", t("export.indent.none")]], (v) => set("indent", v === "2")),
      chk("bignum", t("export.opt.bigAsString"), opts.bigAsString, (v) => set("bigAsString", v), "export.opt.bigAsStringNote"),
      chk("nulls", t("export.opt.keepNulls"), opts.keepNulls, (v) => set("keepNulls", v)),
    ],
    xlsx: [
      { kind: "text", id: "sheet", label: "export.opt.sheet", value: sheet, set: setSheet },
      sel("dt", "export.opt.time", opts.keepTimeText ? "keep" : "excel", [["excel", "yyyy-mm-dd hh:mm:ss"], ["keep", t("export.time.keep")]], (v) => set("keepTimeText", v === "keep")),
      chk("freeze", t("export.opt.freeze"), opts.freeze, (v) => set("freeze", v)),
      chk("numfmt", t("export.opt.numbers"), opts.numbers, (v) => set("numbers", v), "export.opt.numbersNote"),
    ],
    sql: [
      { kind: "text", id: "tbl", label: "export.opt.table", value: target, set: setTarget },
      sel("batch", "export.opt.batch", String(opts.batch), [["500", t("export.batch", { n: 500 })], ["1", t("export.batch", { n: 1 })], ["1000", t("export.batch", { n: 1000 })]], (v) => set("batch", Number(v) as ExportOptions["batch"])),
      chk("ddl", t("export.opt.ddl"), opts.ddl, (v) => set("ddl", v)),
      chk("conflict", engine === "mysql" ? t("export.opt.insertIgnore") : t("export.opt.onConflict"), opts.onConflict, (v) => set("onConflict", v), "export.opt.onConflictNote"),
    ],
    md: [
      sel("align", "export.opt.align", opts.align ? "right" : "none", [["right", t("export.align.right")], ["none", t("export.align.none")]], (v) => set("align", v === "right")),
      chk("mdhead", t("export.opt.mdHeader"), opts.mdHeader, (v) => set("mdHeader", v)),
    ],
  };

  // Excel 没有文本预览：描述工作表和每列写成什么
  const letter = (i: number) => {
    let s = "";
    for (let x = i + 1; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
    return s;
  };
  const xlsxText = () => {
    const head = [t("export.xlsx.summary", { sheet: sheet.trim() || "Sheet1", n: columns.length }), opts.freeze && t("export.xlsx.frozen")].filter(Boolean).join(" · ");
    const cols = columns
      .map((c, i) => {
        const kind =
          c.kind === "number" && opts.numbers ? t("export.xlsx.number") : c.kind === "time" && !opts.keepTimeText ? t("export.xlsx.date") : c.kind === "bool" ? t("export.xlsx.bool") : "";
        return `${letter(i)}:${c.name}${kind ? `（${kind}）` : ""}`;
      })
      .join("   ");
    return `${head}\n${cols}`;
  };
  const previewText = previewError
    ? errorText(previewError, t)
    : !preview
      ? "…"
      : fmt === "xlsx"
        ? xlsxText()
        : (preview.text ?? "").replace(/\n+$/, "") || t("export.previewEmpty");

  const sourceLabel = [conn?.name, req.label].filter(Boolean).join(" · ");

  return (
    <DialogContent
      showCloseButton={false}
      style={{ backdropFilter: "var(--dlg-blur)", WebkitBackdropFilter: "var(--dlg-blur)" }}
      className="flex h-[680px] max-h-[calc(100vh-40px)] w-[840px] max-w-[calc(100vw-40px)] flex-col gap-0 overflow-hidden rounded-[14px] border-bd bg-dlg p-0 text-[13px] text-tx shadow-[0_30px_80px_rgba(0,0,0,.35)] sm:max-w-[840px]"
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          void go();
        }
      }}
    >
      <div className="flex h-[54px] shrink-0 items-center border-b border-bd px-5">
        <DialogTitle className="m-0 text-base font-semibold">{t("export.title")}</DialogTitle>
        <DialogDescription className="m-0 ml-3 truncate text-[13px] text-mu">{sourceLabel}</DialogDescription>
        <div className="flex-1" />
        <button
          type="button"
          aria-label={t("export.close")}
          onClick={actions.closeExport}
          className="flex size-[30px] items-center justify-center rounded-lg text-mu hover:bg-sel/60"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto px-[22px] py-[18px]">
        <div className="flex flex-col gap-2">
          <span className="text-xs text-mu">{t("export.what")}</span>
          <div className="grid grid-cols-3 gap-2">
            {scopes.map((s) => (
              <button
                key={s.id}
                type="button"
                aria-pressed={scope === s.id}
                disabled={s.disabled}
                onClick={() => setScope(s.id)}
                className={cn(
                  "flex min-w-0 flex-col items-start gap-[3px] rounded-[9px] border px-3 py-2.5 text-left text-tx disabled:cursor-not-allowed disabled:opacity-50",
                  pickCls(scope === s.id),
                )}
              >
                <b className="max-w-full truncate font-semibold">{s.label}</b>
                <span className="max-w-full truncate text-xs text-mu" title={s.note}>
                  {s.note}
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-xs text-mu">{t("export.format")}</span>
          <div className="flex gap-2">
            {FORMATS.map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={fmt === id}
                onClick={() => set("format", id)}
                className={cn("h-10 flex-1 rounded-[9px] border text-tx", pickCls(fmt === id), fmt === id && "font-semibold")}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-x-[18px] gap-y-2.5">
          {OPTS[fmt].map((o) => (
            <div key={`${fmt}.${o.id}`} className="flex flex-col gap-1.5">
              {o.kind === "check" ? (
                <label className="mt-[18px] flex h-[34px] items-center gap-2">
                  <input type="checkbox" checked={o.on} onChange={(e) => o.set(e.target.checked)} className="size-4 accent-[var(--ac)]" />
                  {o.label}
                </label>
              ) : (
                <>
                  <label htmlFor={`exp-${o.id}`} className="text-xs text-mu">
                    {t(o.label)}
                  </label>
                  {o.kind === "select" ? (
                    <select id={`exp-${o.id}`} value={o.value} onChange={(e) => o.set(e.target.value)} className={FIELD}>
                      {o.choices.map(([v, l]) => (
                        <option key={v} value={v}>
                          {l}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input id={`exp-${o.id}`} value={o.value} onChange={(e) => o.set(e.target.value)} spellCheck={false} className={cn(FIELD, "font-mono")} />
                  )}
                </>
              )}
              {o.note && <span className="text-[11.5px] text-mu">{t(o.note)}</span>}
            </div>
          ))}
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="text-xs text-mu">{t("export.preview")}</span>
          <div
            className={cn(
              "max-h-[120px] overflow-auto rounded-[9px] border border-bd bg-bg px-3.5 py-2.5 font-mono text-xs leading-5 whitespace-pre select-text",
              previewError ? "text-prod" : "text-tx",
            )}
          >
            {previewText}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2.5 border-t border-bd bg-dlg-side px-[22px] py-3">
        <div role="group" aria-label={t("export.to")} className="flex rounded-[9px] border border-bd bg-bg p-[3px]">
          {(["file", "clip"] as const).map((d) => (
            <button
              key={d}
              type="button"
              aria-pressed={dest === d}
              onClick={() => setDest(d)}
              className={cn("h-[26px] rounded-md border-none px-3", dest === d ? "bg-surf font-semibold text-tx" : "bg-transparent text-mu")}
            >
              {t(d === "file" ? "export.dest.file" : "export.dest.clip")}
            </button>
          ))}
        </div>
        <span className={cn("min-w-0 flex-1 truncate text-xs", dest === "file" ? "font-mono text-mu" : clipBlocked ? "text-warn-text" : "text-mu")} title={destText}>
          {destText}
        </span>
        <span className="shrink-0 text-xs text-mu">{sizeText}</span>
        <button type="button" onClick={actions.closeExport} className="h-[34px] shrink-0 rounded-lg border border-bd bg-transparent px-3.5 text-tx hover:bg-sel/60">
          {t("export.cancel")}
        </button>
        <button
          type="button"
          onClick={() => void go()}
          disabled={!canGo}
          className="h-[34px] shrink-0 rounded-lg border-none bg-ac px-4 font-semibold text-on-ac disabled:opacity-50"
        >
          {goLabel}
        </button>
      </div>
    </DialogContent>
  );
}
