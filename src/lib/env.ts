import type { T } from "@/i18n";
import type { Env } from "./types";

export const ENV_ORDER: Env[] = ["local", "dev", "test", "pre", "prod"];

/** 环境色，对应设计稿 envColor：生产红、测试/预发布琥珀、开发绿、本地灰 */
export const ENV_COLOR: Record<Env, string> = {
  local: "var(--mu)",
  dev: "var(--ac)",
  test: "var(--warn)",
  pre: "var(--warn)",
  prod: "var(--prod)",
};

export function envLabel(env: Env, t: T) {
  return t(`env.${env}`);
}

export function envTag(env: Env, readOnly: boolean, t: T) {
  const suffix = readOnly ? t("env.readOnly") : env === "local" || env === "dev" ? t("env.writable") : "";
  const label = envLabel(env, t) + (suffix ? " · " + suffix : "");
  const style =
    env === "prod"
      ? { background: "var(--prod-soft)", color: "var(--prod)" }
      : env === "pre" || env === "test"
        ? { background: "var(--warn-soft)", color: "var(--warn-text)" }
        : { background: "var(--ac-soft)", color: "var(--ac-text)" };
  return { label, style };
}

export function envHint(env: Env, t: T) {
  return env === "prod" ? t("env.hint.prod") : env === "pre" ? t("env.hint.pre") : t("env.hint.other");
}
