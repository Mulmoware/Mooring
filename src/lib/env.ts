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

/** 标签上用的短名：英文是 PROD / STAGING / TEST，侧边栏窄，放得下 */
export function envShort(env: Env, t: T) {
  return t(`env.tag.${env}`);
}

/** 标题栏的环境标签：“生产 · 只读”“PROD · read-only”“本地 · 可写” */
export function envTag(env: Env, readOnly: boolean, t: T) {
  const suffix = readOnly ? t("env.tag.readOnly") : env === "local" || env === "dev" ? t("env.tag.writable") : "";
  const label = envShort(env, t) + (suffix ? " · " + suffix : "");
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
