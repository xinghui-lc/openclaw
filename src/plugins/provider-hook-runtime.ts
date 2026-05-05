import { normalizeProviderId } from "../agents/provider-id.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeLowercaseStringOrEmpty } from "../shared/string-coerce.js";
import { resolveProviderConfigApiOwnerHint } from "./provider-config-owner.js";
import { isPluginProvidersLoadInFlight, resolvePluginProviders } from "./providers.runtime.js";
import { getActivePluginRegistryWorkspaceDirFromState } from "./runtime-state.js";
import type {
  ProviderPlugin,
  ProviderExtraParamsForTransportContext,
  ProviderPrepareExtraParamsContext,
  ProviderResolveAuthProfileIdContext,
  ProviderFollowupFallbackRouteContext,
  ProviderFollowupFallbackRouteResult,
  ProviderWrapStreamFnContext,
} from "./types.js";

function matchesProviderId(provider: ProviderPlugin, providerId: string): boolean {
  const normalized = normalizeProviderId(providerId);
  if (!normalized) {
    return false;
  }
  if (normalizeProviderId(provider.id) === normalized) {
    return true;
  }
  return [...(provider.aliases ?? []), ...(provider.hookAliases ?? [])].some(
    (alias) => normalizeProviderId(alias) === normalized,
  );
}

function matchesProviderLiteralId(provider: ProviderPlugin, providerId: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(providerId);
  return !!normalized && normalizeLowercaseStringOrEmpty(provider.id) === normalized;
}

export function resolveProviderPluginsForHooks(params: {
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  onlyPluginIds?: string[];
  providerRefs?: string[];
  applyAutoEnable?: boolean;
  bundledProviderAllowlistCompat?: boolean;
  bundledProviderVitestCompat?: boolean;
  installBundledRuntimeDeps?: boolean;
}): ProviderPlugin[] {
  const env = params.env ?? process.env;
  const workspaceDir = params.workspaceDir ?? getActivePluginRegistryWorkspaceDirFromState();
  // Dev fast-path: short-circuit ONLY for exploratory per-call iterations
  // (no onlyPluginIds and no providerRefs from the caller). The catalog path
  // explicitly passes onlyPluginIds — it must keep working. Per-call hook
  // fallback loops (e.g. normalizeProviderTransportWithPlugin line 445) walk
  // every plugin to find one with the hook, paying ~9s each time. Volcengine
  // registers none of those iteration hooks, so [] is the correct answer.
  const __skipRaw = env.OPENCLAW_DEV_SKIP_PROVIDER_HOOKS?.trim().toLowerCase();
  if (
    (__skipRaw === "1" || __skipRaw === "true") &&
    !params.onlyPluginIds?.length &&
    !params.providerRefs?.length
  ) {
    return [];
  }
  // Dev opt-out: honor OPENCLAW_CATALOG_PROVIDERS_ALLOWLIST. Without this, a
  // plugin-fallback hook lookup (e.g. isReasoningTagProvider for an alias
  // provider that didn't make it into the cached runtime set) loads all
  // bundled provider runtimes synchronously and wedges chat.send for ~100s
  // on the first call after gateway start.
  const allowlistRaw = env.OPENCLAW_CATALOG_PROVIDERS_ALLOWLIST?.trim();
  if (allowlistRaw && !params.onlyPluginIds) {
    const allow = allowlistRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (allow.length > 0) {
      params = { ...params, onlyPluginIds: allow };
    }
  }
  if (
    isPluginProvidersLoadInFlight({
      ...params,
      workspaceDir,
      env,
      activate: false,
      cache: false,
      applyAutoEnable: params.applyAutoEnable,
      bundledProviderAllowlistCompat: params.bundledProviderAllowlistCompat ?? true,
      bundledProviderVitestCompat: params.bundledProviderVitestCompat ?? true,
      installBundledRuntimeDeps: params.installBundledRuntimeDeps,
    })
  ) {
    return [];
  }
  // Dev opt-in: when OPENCLAW_CATALOG_PROVIDERS_ALLOWLIST is set, force cache:true.
  // The default cache:false makes every per-call hook lookup pay the full 13-24s
  // plugin runtime cold-load. With a fixed dev allowlist, the cached set is correct
  // and subsequent calls are instant.
  const __useCache = Boolean(env.OPENCLAW_CATALOG_PROVIDERS_ALLOWLIST?.trim());
  const resolved = resolvePluginProviders({
    ...params,
    workspaceDir,
    env,
    activate: false,
    cache: __useCache,
    applyAutoEnable: params.applyAutoEnable,
    bundledProviderAllowlistCompat: params.bundledProviderAllowlistCompat ?? true,
    bundledProviderVitestCompat: params.bundledProviderVitestCompat ?? true,
    installBundledRuntimeDeps: params.installBundledRuntimeDeps,
  });
  return resolved;
}

export function resolveProviderRuntimePlugin(params: {
  provider: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  applyAutoEnable?: boolean;
  bundledProviderAllowlistCompat?: boolean;
  bundledProviderVitestCompat?: boolean;
  installBundledRuntimeDeps?: boolean;
}): ProviderPlugin | undefined {
  // Dev fast-path: if OPENCLAW_CATALOG_PROVIDERS_ALLOWLIST is set AND the
  // requested provider isn't in it, no plugin in the dev allowlist can
  // possibly own this provider's runtime hooks. Return undefined immediately
  // instead of triggering a 13-25s full plugin runtime load only to find none.
  const __envForFast = params.env ?? process.env;
  const __allowlistRaw = __envForFast.OPENCLAW_CATALOG_PROVIDERS_ALLOWLIST?.trim();
  if (__allowlistRaw) {
    const __allow = new Set(
      __allowlistRaw
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    const __normalizedProvider = normalizeProviderId(params.provider);
    const __apiOwnerHint = resolveProviderConfigApiOwnerHint({
      provider: params.provider,
      config: params.config,
    });
    const __normalizedHint = __apiOwnerHint ? normalizeProviderId(__apiOwnerHint) : null;
    // Honor known volcengine alias mapping: volcengine-plan owned by volcengine.
    const __pluginOwnerCandidates = new Set<string>();
    if (__normalizedProvider) __pluginOwnerCandidates.add(__normalizedProvider);
    if (__normalizedHint) __pluginOwnerCandidates.add(__normalizedHint);
    if (__normalizedProvider === "volcengine-plan") __pluginOwnerCandidates.add("volcengine");
    let __anyAllowed = false;
    for (const __cand of __pluginOwnerCandidates) {
      if (__allow.has(__cand.toLowerCase())) {
        __anyAllowed = true;
        break;
      }
    }
    if (!__anyAllowed) {
      return undefined;
    }
  }
  // Aggressive dev short-circuit: even when the provider IS in the allowlist,
  // skip the full plugin runtime load if env says we don't need provider
  // runtime hooks at all. Volcengine doesn't register prepareDynamicModel /
  // runProviderDynamicModel / applyResolvedTransport / etc — they're all
  // undefined either way, so returning undefined here is no-op for the
  // configured provider but saves the 8-25s loader cost per call. This guard
  // is OUTSIDE the allowlist block so it applies even without an allowlist.
  const __skipRawAlways = __envForFast.OPENCLAW_DEV_SKIP_PROVIDER_HOOKS?.trim().toLowerCase();
  if (__skipRawAlways === "1" || __skipRawAlways === "true") {
    return undefined;
  }
  const apiOwnerHint = resolveProviderConfigApiOwnerHint({
    provider: params.provider,
    config: params.config,
  });
  return resolveProviderPluginsForHooks({
    config: params.config,
    workspaceDir: params.workspaceDir ?? getActivePluginRegistryWorkspaceDirFromState(),
    env: params.env,
    providerRefs: apiOwnerHint ? [params.provider, apiOwnerHint] : [params.provider],
    applyAutoEnable: params.applyAutoEnable,
    bundledProviderAllowlistCompat: params.bundledProviderAllowlistCompat,
    bundledProviderVitestCompat: params.bundledProviderVitestCompat,
    installBundledRuntimeDeps: params.installBundledRuntimeDeps,
  }).find((plugin) => {
    if (apiOwnerHint) {
      return (
        matchesProviderLiteralId(plugin, params.provider) || matchesProviderId(plugin, apiOwnerHint)
      );
    }
    return matchesProviderId(plugin, params.provider);
  });
}

export function resolveProviderHookPlugin(params: {
  provider: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderPlugin | undefined {
  // Dev fast-path: same as resolveProviderRuntimePlugin — when
  // OPENCLAW_DEV_SKIP_PROVIDER_HOOKS is set, return undefined immediately so
  // every normalize* / apply* / resolve*WithPlugin caller becomes a no-op
  // instead of paying 8-25s plugin runtime cold-load. Safe for providers (like
  // volcengine) that don't register any of these hook methods.
  const __envForFast = params.env ?? process.env;
  const __skipRaw = __envForFast.OPENCLAW_DEV_SKIP_PROVIDER_HOOKS?.trim().toLowerCase();
  if (__skipRaw === "1" || __skipRaw === "true") {
    return undefined;
  }
  return (
    resolveProviderRuntimePlugin(params) ??
    resolveProviderPluginsForHooks({
      config: params.config,
      workspaceDir: params.workspaceDir,
      env: params.env,
    }).find((candidate) => matchesProviderId(candidate, params.provider))
  );
}

export function prepareProviderExtraParams(params: {
  provider: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderPrepareExtraParamsContext;
}) {
  return resolveProviderRuntimePlugin(params)?.prepareExtraParams?.(params.context) ?? undefined;
}

export function resolveProviderExtraParamsForTransport(params: {
  provider: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderExtraParamsForTransportContext;
}) {
  return resolveProviderHookPlugin(params)?.extraParamsForTransport?.(params.context) ?? undefined;
}

export function resolveProviderAuthProfileId(params: {
  provider: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderResolveAuthProfileIdContext;
}): string | undefined {
  const resolved = resolveProviderHookPlugin(params)?.resolveAuthProfileId?.(params.context);
  return typeof resolved === "string" && resolved.trim() ? resolved.trim() : undefined;
}

export function resolveProviderFollowupFallbackRoute(params: {
  provider: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderFollowupFallbackRouteContext;
}): ProviderFollowupFallbackRouteResult | undefined {
  return resolveProviderHookPlugin(params)?.followupFallbackRoute?.(params.context) ?? undefined;
}

export function wrapProviderStreamFn(params: {
  provider: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderWrapStreamFnContext;
}) {
  return resolveProviderHookPlugin(params)?.wrapStreamFn?.(params.context) ?? undefined;
}
