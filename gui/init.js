// 用量状态栏: Codex++-style status pills with tabbed stats popovers for OpenCode Desktop.
// Reads only local session state and the active server's session messages.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const POPOVER_SPEED = "usage-speed";
const POPOVER_REQUESTS = "usage-requests";
const POPOVER_DURATION = "usage-duration";
const POPOVER_MODEL = "usage-model";
const POPOVER_CONTEXT = "usage-context";
const PILL_SPEED = "usage-pill-speed";
const PILL_REQUESTS = "usage-pill-requests";
const PILL_DURATION = "usage-pill-duration";
const PILL_CONTEXT = "usage-pill-context";
const MODEL_PILL_KEY = "usage-model-status";
const PAGE_LIMIT = 20;
const MAX_PAGES = 10;
const DURATION_PAGE_LIMIT = 100;
const DURATION_MAX_PAGES = 200;
const MAX_DECODE_TOKENS_PER_SECOND = 3000;

const EMPTY_TOTALS = Object.freeze({
  has: false,
  uncached: 0,
  cacheRead: 0,
  output: 0,
  total: 0,
  hit: null,
});

module.exports = plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");
  const Models = ctx.GetService("Models");
  const Composer = ctx.GetService("Composer");
  const System = ctx.GetService("System");
  const Popover = ctx.GetService("Popover");
  const Theme = ctx.GetService("Theme");

  const changed = ctx.CreateSignal();
  const state = { speedTab: "live", tokenTab: "request" };

  ctx.BindHotState(
    () => ({ speedTab: state.speedTab, tokenTab: state.tokenTab }),
    (saved) => {
      if (!saved || typeof saved !== "object") return;
      if (saved.speedTab === "live" || saved.speedTab === "turn") state.speedTab = saved.speedTab;
      if (saved.tokenTab === "request" || saved.tokenTab === "turn" || saved.tokenTab === "session") {
        state.tokenTab = saved.tokenTab;
      }
    },
  );

  let disposed = false;
  let currentSessionId = "";
  let newestMessages = [];
  let sessionTotals = null;
  let durationStats = null;
  const durationCache = new Map();
  let durationScanInFlight = false;
  let durationScanPending = null;
  let durationScanKey = "";
  let fetchTimer = null;
  let tickTimer = null;
  let pollInFlight = false;
  let pollPending = false;
  let fetchSeq = 0;
  let lastFetchAt = 0;
  let lastRefreshAt = 0;
  let refreshTimer = null;
  let lastBusy = false;
  let busySince = 0;
  let activePill = "";
  let popoverWatch = null;

  function now() {
    try {
      return System.Now();
    } catch (_) {
      return Date.now();
    }
  }

  function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function cancel(handle) {
    if (handle != null) {
      try {
        task.cancel(handle);
      } catch (_) {
        // Already settled.
      }
    }
    return null;
  }

  function isBusy(session) {
    return !!(session && (session.busy || session.status === "busy" || session.status === "waiting-permission"));
  }

  function timeOpt(message, field) {
    const value = message && typeof message.time === "object" && message.time !== null ? message.time[field] : null;
    return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : null;
  }

  function usageOf(message) {
    const tokens = message && message.tokens;
    if (!tokens || typeof tokens !== "object") return null;
    const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache : null;
    return {
      input: num(tokens.input),
      output: num(tokens.output),
      reasoning: num(tokens.reasoning),
      cacheRead: num(tokens.cacheRead != null ? tokens.cacheRead : cache ? cache.read : 0),
      cacheWrite: num(tokens.cacheWrite != null ? tokens.cacheWrite : cache ? cache.write : 0),
    };
  }

  function truthy(value) {
    return value != null && value !== false && value !== "";
  }

  function isTerminalAssistant(message) {
    if (!message || message.type !== "assistant") return false;
    if (truthy(message.retry) || truthy(message.error)) return true;
    const finish = message.finish;
    return typeof finish === "string" && finish !== "" && finish !== "tool-calls" && finish !== "unknown";
  }

  // Mirrors OpenCode's own turn helper: visible reasoning text is counted in UTF-16 units.
  function hiddenReasoning(step, reasoning) {
    if (reasoning <= 0 || !Array.isArray(step.content)) return false;
    let visible = 0;
    const parts = step.content;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part && part.type === "reasoning" && typeof part.text === "string") visible += part.text.length;
    }
    return visible < reasoning;
  }

  // Exact port of OpenCode's turn.tokensPerSecondRange (newest-first slices walk with step = -1).
  function tokensPerSecondRange(list, from, to, step) {
    let output = 0;
    let total = 0;
    for (let k = from; step > 0 ? k <= to : k >= to; k += step) {
      const s = list[k];
      if (!s || s.type !== "assistant") continue;
      const streamed = timeOpt(s, "streamed");
      if (streamed == null) return null;
      const usage = s.tokens && typeof s.tokens === "object" ? s.tokens : {};
      const reasoning = typeof usage.reasoning === "number" ? usage.reasoning : 0;
      const tokens = (typeof usage.output === "number" ? usage.output : 0) + reasoning;
      const first = timeOpt(s, "firstToken");
      const decode = first == null ? null : Math.max(streamed - first, 0);
      if (
        decode == null ||
        tokens > (decode / 1000) * MAX_DECODE_TOKENS_PER_SECOND ||
        hiddenReasoning(s, reasoning)
      ) {
        const created = timeOpt(s, "created");
        if (created == null) return null;
        total += Math.max(streamed - created, 0);
      } else {
        total += decode;
      }
      output += tokens;
    }
    if (output <= 0 || total <= 0) return null;
    return output / (total / 1000);
  }

  // While the last step is still streaming it has no tokens yet; score the steps that do.
  function partialDecodeSpeed(list, from, to) {
    let output = 0;
    let total = 0;
    for (let k = from; k >= to; k--) {
      const s = list[k];
      if (!s || s.type !== "assistant" || !s.tokens || typeof s.tokens !== "object") continue;
      const streamed = timeOpt(s, "streamed");
      if (streamed == null) return null;
      const usage = s.tokens;
      const reasoning = typeof usage.reasoning === "number" ? usage.reasoning : 0;
      const tokens = (typeof usage.output === "number" ? usage.output : 0) + reasoning;
      const first = timeOpt(s, "firstToken");
      const decode = first == null ? null : Math.max(streamed - first, 0);
      if (
        decode == null ||
        tokens > (decode / 1000) * MAX_DECODE_TOKENS_PER_SECOND ||
        hiddenReasoning(s, reasoning)
      ) {
        const created = timeOpt(s, "created");
        if (created == null) return null;
        total += Math.max(streamed - created, 0);
      } else {
        total += decode;
      }
      output += tokens;
    }
    if (output <= 0 || total <= 0) return null;
    return output / (total / 1000);
  }

  // Finds the latest turn's input in a newest-first slice. An idle marker older than the
  // collected inputs is the previous turn boundary (non-legacy); without any idle markers the
  // nearest input is the turn's prompt (legacy).
  function scanTurn(newest) {
    let sawInput = false;
    let anyIdle = false;
    let near = -1;
    let far = -1;
    let boundary = false;
    for (let i = 0; i < newest.length; i++) {
      const message = newest[i];
      const type = message && message.type;
      if (type === "idle") {
        anyIdle = true;
        if (sawInput) {
          boundary = true;
          break;
        }
        continue;
      }
      if (type === "user" || type === "synthetic") {
        if (!sawInput) near = i;
        sawInput = true;
        far = i;
      }
    }
    const start = boundary || anyIdle ? far : near;
    return { sawInput, anyIdle, near, far, boundary, start };
  }

  function pagesEnough(newest) {
    const scan = scanTurn(newest);
    if (scan.boundary) return true;
    if (scan.sawInput && !scan.anyIdle) return true;
    return false;
  }

  function makeTotals(uncached, cacheRead, output) {
    const prompt = uncached + cacheRead;
    return {
      has: true,
      uncached,
      cacheRead,
      output,
      total: prompt + output,
      hit: prompt > 0 ? cacheRead / prompt : null,
    };
  }

  function sessionTokenTotals(tokens) {
    const usage = usageOf({ tokens });
    if (!usage) return null;
    return makeTotals(usage.input + usage.cacheWrite, usage.cacheRead, usage.output + usage.reasoning);
  }

  function computeLatestRequest(newest) {
    for (let i = 0; i < newest.length; i++) {
      const message = newest[i];
      if (!message || message.type !== "assistant") continue;
      const usage = usageOf(message);
      if (!usage) continue;
      const created = timeOpt(message, "created");
      const first = timeOpt(message, "firstToken");
      const streamed = timeOpt(message, "streamed");
      const completed = timeOpt(message, "completed");
      const end = completed != null ? completed : streamed;
      const durationMs = created != null && end != null ? Math.max(0, end - created) : null;
      const ttftMs = created != null && first != null ? Math.max(0, first - created) : null;
      const output = usage.output + usage.reasoning;
      const decodeMs = durationMs != null && ttftMs != null ? Math.max(0, durationMs - ttftMs) : null;
      const uncached = usage.input + usage.cacheWrite;
      return {
        has: true,
        durationMs,
        ttftMs,
        output,
        recentSpeed: decodeMs != null && decodeMs > 0 ? output / (decodeMs / 1000) : null,
        callSpeed: durationMs != null && durationMs > 0 ? output / (durationMs / 1000) : null,
        uncached,
        cacheRead: usage.cacheRead,
        total: uncached + usage.cacheRead + output,
      };
    }
    return {
      has: false,
      durationMs: null,
      ttftMs: null,
      output: null,
      recentSpeed: null,
      callSpeed: null,
      uncached: 0,
      cacheRead: 0,
      total: 0,
    };
  }

  function computeTurn(newest, nowMs, busy) {
    const empty = {
      has: false,
      hasInput: false,
      elapsedMs: null,
      tps: null,
      avgTtftMs: null,
      callSpeed: null,
      throughput: null,
      uncached: null,
      cacheRead: null,
      output: null,
      total: null,
      hit: null,
    };
    const scan = scanTurn(newest);
    if (!scan.sawInput || scan.start < 0) return empty;
    const start = scan.start;
    const inputCreated = timeOpt(newest[start], "created");
    let terminalIndex = -1;
    for (let i = 0; i < start; i++) {
      const message = newest[i];
      if (message && message.type === "assistant" && isTerminalAssistant(message)) {
        terminalIndex = i;
        break;
      }
    }
    const firstIdx = terminalIndex >= 0 ? terminalIndex : 0;
    let tps = null;
    if (terminalIndex >= 0) {
      if (start - 1 >= terminalIndex) tps = tokensPerSecondRange(newest, start - 1, terminalIndex, -1);
    } else if (start - 1 >= 0) {
      tps = partialDecodeSpeed(newest, start - 1, 0);
    }

    let output = 0;
    let uncached = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let requestMs = 0;
    let ttftSum = 0;
    let ttftCount = 0;
    let steps = 0;
    let tokenSteps = 0;
    let newestEnd = inputCreated != null ? inputCreated : 0;
    for (let i = firstIdx; i < start; i++) {
      const message = newest[i];
      if (!message || message.type !== "assistant") continue;
      steps++;
      const created = timeOpt(message, "created");
      const completed = timeOpt(message, "completed");
      const streamed = timeOpt(message, "streamed");
      const last = completed != null ? completed : streamed != null ? streamed : created;
      if (last != null && last > newestEnd) newestEnd = last;
      const usage = usageOf(message);
      if (!usage) continue;
      tokenSteps++;
      output += usage.output + usage.reasoning;
      uncached += usage.input + usage.cacheWrite;
      cacheRead += usage.cacheRead;
      cacheWrite += usage.cacheWrite;
      const end = completed != null ? completed : streamed;
      if (created != null && end != null) requestMs += Math.max(0, end - created);
      const first = timeOpt(message, "firstToken");
      if (created != null && first != null) {
        ttftSum += Math.max(0, first - created);
        ttftCount++;
      }
    }
    if (steps === 0) return empty;

    let endMs = null;
    if (terminalIndex >= 0) {
      const terminal = newest[terminalIndex];
      const completed = timeOpt(terminal, "completed");
      const streamed = timeOpt(terminal, "streamed");
      endMs = completed != null ? completed : streamed;
    } else {
      endMs = busy ? Math.max(nowMs, newestEnd) : newestEnd;
    }
    let elapsedMs = inputCreated != null && endMs != null ? Math.max(0, endMs - inputCreated) : null;
    if (elapsedMs != null && elapsedMs <= 0) elapsedMs = null;
    const hasTokens = tokenSteps > 0;
    const promptTotal = uncached + cacheRead;
    return {
      has: hasTokens,
      hasInput: inputCreated != null,
      elapsedMs,
      tps,
      avgTtftMs: ttftCount > 0 ? ttftSum / ttftCount : null,
      callSpeed: hasTokens && requestMs > 0 ? output / (requestMs / 1000) : null,
      throughput: hasTokens && elapsedMs != null && elapsedMs > 0 ? output / (elapsedMs / 1000) : null,
      uncached: hasTokens ? uncached : null,
      cacheRead: hasTokens ? cacheRead : null,
      output: hasTokens ? output : null,
      total: hasTokens ? promptTotal + output : null,
      hit: hasTokens && promptTotal > 0 ? cacheRead / promptTotal : null,
    };
  }

  function resolveContextLimit(session) {
    let providerId = session && session.usageProviderId ? session.usageProviderId : "";
    let modelId = session && session.usageModelId ? session.usageModelId : "";
    if (!modelId) {
      providerId = session && session.providerId ? session.providerId : "";
      modelId = session && session.modelId ? session.modelId : "";
    }
    let limit = 0;
    if (providerId && modelId) {
      try {
        const info = Models.Get(providerId, modelId);
        if (info && info.contextLimit > 0) limit = info.contextLimit;
      } catch (_) {
        // Model catalog may not know this model yet.
      }
    }
    if (!limit) {
      try {
        const model = Composer.Model();
        if (model) {
          const info = Models.Get(model.providerId, model.modelId);
          if (info && info.contextLimit > 0) limit = info.contextLimit;
        }
      } catch (_) {
        // No composer model.
      }
    }
    return limit;
  }

  function computeContext(session) {
    const usage = session && session.usage ? session.usage : null;
    let total = 0;
    if (usage) {
      const cache = usage.cache && typeof usage.cache === "object" ? usage.cache : null;
      total =
        num(usage.input) +
        num(usage.output) +
        num(usage.reasoning) +
        num(usage.cacheRead != null ? usage.cacheRead : cache ? cache.read : 0) +
        num(usage.cacheWrite != null ? usage.cacheWrite : cache ? cache.write : 0);
    }
    const limit = resolveContextLimit(session);
    const percent = usage && limit > 0 ? Math.round((total / limit) * 100) : null;
    return { total, limit, percent, hasUsage: !!usage };
  }

  function displayModelName(session) {
    let modelId = session && (session.modelId || session.usageModelId);
    if (!modelId) {
      try {
        const model = Composer.Model();
        if (model && model.modelId) modelId = model.modelId;
      } catch (_) {
        // Ignore.
      }
    }
    return modelId || "模型";
  }

  function resolveModelStatus(session) {
    let providerId = "";
    let modelId = "";
    try {
      const model = Composer.Model();
      if (model) {
        providerId = model.providerId || "";
        modelId = model.modelId || "";
      }
    } catch (_) {
      // No composer model.
    }
    if (!providerId) providerId = session ? session.providerId || session.usageProviderId || "" : "";
    if (!modelId) modelId = session ? session.modelId || session.usageModelId || "" : "";
    let info = null;
    if (providerId && modelId) {
      try {
        info = Models.Get(providerId, modelId);
      } catch (_) {
        info = null;
      }
    }
    const providerName = info && info.providerName ? info.providerName : providerId || "--";
    const modelName = modelId || (info && info.modelName ? info.modelName : "") || "--";
    return { providerId, modelId, providerName, modelName };
  }

  function formatSpeed(speed) {
    if (speed == null || !Number.isFinite(speed) || speed <= 0) return "\u2014 tok/s";
    if (speed >= 10) return Math.round(speed) + " tok/s";
    return (Math.round(speed * 10) / 10).toFixed(1) + " tok/s";
  }

  function formatDuration(ms) {
    if (ms == null || !Number.isFinite(ms) || ms <= 0) return "\u2014";
    if (ms < 1000) return Math.round(ms) + "ms";
    if (ms < 60000) return (ms / 1000).toFixed(1) + "s";
    if (ms < 3600000) return Math.floor(ms / 60000) + "m " + Math.floor((ms % 60000) / 1000) + "s";
    if (ms < 86400000) return Math.floor(ms / 3600000) + "h " + Math.floor((ms % 3600000) / 60000) + "m";
    return Math.floor(ms / 86400000) + "d " + Math.floor((ms % 86400000) / 3600000) + "h";
  }

  function formatTokens(value) {
    const n = num(value);
    if (n >= 1000000000) return (n / 1000000000).toFixed(2).replace(/\.?0+$/, "") + "B";
    if (n >= 1000000) return (n / 1000000).toFixed(n >= 10000000 ? 0 : 1).replace(/\.0$/, "") + "M";
    if (n >= 1000) return (n / 1000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0$/, "") + "K";
    return String(Math.round(n));
  }

  function formatCount(value) {
    const n = Math.round(num(value));
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  function formatHit(rate) {
    if (rate == null || !Number.isFinite(rate) || rate < 0) return "\u2014";
    const pct = rate * 100;
    if (pct >= 100) return "100%";
    const rounded = Math.round(pct * 10) / 10;
    if (rounded >= 100) return "99.9%";
    return rounded.toFixed(1) + "%";
  }

  function responseJson(response) {
    if (!response) return null;
    let value = response.json;
    if (typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch (_) {
        return null;
      }
    }
    if (value == null && typeof response.text === "string") {
      try {
        value = JSON.parse(response.text);
      } catch (_) {
        return null;
      }
    }
    return value && typeof value === "object" ? value : null;
  }

  function parseSessionTokens(json) {
    if (!json || typeof json !== "object") return null;
    const data = json.data && typeof json.data === "object" ? json.data : json;
    return data.tokens && typeof data.tokens === "object" ? sessionTokenTotals(data.tokens) : null;
  }

  async function fetchPage(path, timeout) {
    try {
      const response = await Server.RequestAsync("GET", path, null, { timeout });
      if (!response || !response.ok) return null;
      return responseJson(response);
    } catch (_) {
      return null;
    }
  }

  function latestTerminalId(newest) {
    for (let i = 0; i < newest.length; i++) {
      const message = newest[i];
      if (message && message.type === "assistant" && isTerminalAssistant(message)) {
        return typeof message.id === "string" ? message.id : "";
      }
    }
    return "";
  }

  function projectMessage(message) {
    if (!message || typeof message !== "object") return null;
    let used = false;
    if (message.type === "assistant") {
      const usage = usageOf(message);
      if (usage) {
        used = usage.input + usage.output + usage.reasoning + usage.cacheRead + usage.cacheWrite > 0;
      }
    }
    return {
      id: typeof message.id === "string" ? message.id : "",
      type: message.type,
      created: timeOpt(message, "created"),
      completed: timeOpt(message, "completed"),
      finish: message.finish,
      retry: message.retry,
      error: message.error,
      used,
    };
  }

  // Totals the completed turns the same way as the Codex++ status line: each turn's duration
  // (prompt -> terminal assistant completion) is floored to whole seconds, then summed.
  function computeTotalDuration(newestAll) {
    const chrono = [];
    for (let i = newestAll.length - 1; i >= 0; i--) {
      if (newestAll[i]) chrono.push(newestAll[i]);
    }
    let seconds = 0;
    let rounds = 0;
    let requests = 0;
    let lastTerminalId = "";
    let lastUsedId = "";
    for (let i = 0; i < chrono.length; i++) {
      const item = chrono[i];
      if (item.used) {
        requests++;
        if (item.id) lastUsedId = item.id;
      }
      if (item.type === "assistant" && isTerminalAssistant(item) && item.id) lastTerminalId = item.id;
    }
    function countSegment(segment) {
      let input = null;
      for (let i = 0; i < segment.length; i++) {
        const type = segment[i].type;
        if (type === "user" || type === "synthetic") {
          input = segment[i];
          break;
        }
      }
      if (!input || input.created == null) return;
      let terminal = null;
      for (let i = segment.length - 1; i >= 0; i--) {
        const message = segment[i];
        if (message.type === "assistant" && isTerminalAssistant(message)) {
          terminal = message;
          break;
        }
      }
      if (!terminal || terminal.completed == null) return;
      seconds += Math.floor(Math.max(0, terminal.completed - input.created) / 1000);
      rounds++;
    }
    let firstIdle = -1;
    for (let i = 0; i < chrono.length; i++) {
      if (chrono[i].type === "idle") {
        firstIdle = i;
        break;
      }
    }
    if (firstIdle < 0) {
      let segment = [];
      for (let i = 0; i < chrono.length; i++) {
        const message = chrono[i];
        if (message.type === "user" || message.type === "synthetic") {
          countSegment(segment);
          segment = [message];
        } else {
          segment.push(message);
        }
      }
      countSegment(segment);
    } else {
      let segment = [];
      for (let i = 0; i < firstIdle; i++) {
        const message = chrono[i];
        if (message.type === "user" || message.type === "synthetic") {
          countSegment(segment);
          segment = [message];
        } else {
          segment.push(message);
        }
      }
      countSegment(segment);
      segment = [];
      for (let i = firstIdle; i < chrono.length; i++) {
        const message = chrono[i];
        if (message.type === "idle") {
          countSegment(segment);
          segment = [];
        } else {
          segment.push(message);
        }
      }
      countSegment(segment);
    }
    return { seconds, rounds, requests, terminalId: lastTerminalId, lastUsedId };
  }

  // Adds the in-flight (or just-finished but not yet rescanned) turn to the completed totals,
  // and counts assistant requests that arrived after the last full-history scan.
  function currentDuration(newest, nowMs, busy) {
    const base = durationStats;
    if (!base) return null;
    let addSeconds = 0;
    let addRounds = 0;
    const scan = scanTurn(newest);
    if (scan.sawInput && scan.start >= 0) {
      const inputCreated = timeOpt(newest[scan.start], "created");
      if (inputCreated != null) {
        let terminal = null;
        for (let i = 0; i < scan.start; i++) {
          const message = newest[i];
          if (message && message.type === "assistant" && isTerminalAssistant(message)) {
            terminal = message;
            break;
          }
        }
        let endMs = null;
        if (terminal) {
          const terminalId = typeof terminal.id === "string" ? terminal.id : "";
          if (terminalId !== base.terminalId) {
            const completed = timeOpt(terminal, "completed");
            if (completed != null) endMs = completed;
            else if (busy) endMs = Math.max(nowMs, inputCreated);
          }
        } else if (busy) {
          endMs = Math.max(nowMs, inputCreated);
        }
        if (endMs != null) {
          addSeconds = Math.floor(Math.max(0, endMs - inputCreated) / 1000);
          addRounds = 1;
        }
      }
    }
    let addRequests = 0;
    const lastId = base.lastUsedId || "";
    let limit = newest.length;
    if (lastId) {
      let found = -1;
      for (let i = 0; i < newest.length; i++) {
        const message = newest[i];
        if (message && message.type === "assistant" && message.id === lastId) {
          found = i;
          break;
        }
      }
      limit = found;
    }
    for (let i = 0; i < limit; i++) {
      const message = newest[i];
      if (!message || message.type !== "assistant") continue;
      const usage = usageOf(message);
      if (!usage) continue;
      if (usage.input + usage.output + usage.reasoning + usage.cacheRead + usage.cacheWrite > 0) addRequests++;
    }
    return {
      seconds: base.seconds + addSeconds,
      rounds: base.rounds + addRounds,
      requests: base.requests + addRequests,
    };
  }

  function formatChineseDuration(seconds) {
    if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "\u2014";
    const total = Math.floor(seconds);
    if (total <= 0) return "0秒";
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    let out = "";
    if (days > 0) out += days + "天";
    if (hours > 0) out += hours + "时";
    if (mins > 0) out += mins + "分";
    if (secs > 0) out += secs + "秒";
    return out;
  }

  function queueDurationScan(sessionId, terminalId) {
    if (disposed || !sessionId) return;
    const key = sessionId + "|" + terminalId;
    if (durationScanInFlight) {
      if (key !== durationScanKey) durationScanPending = { sessionId, terminalId, key };
      return;
    }
    durationScanInFlight = true;
    durationScanKey = key;
    task.spawn(runDurationScan, sessionId, terminalId, key);
  }

  async function runDurationScan(sessionId, terminalId, key) {
    try {
      const enc = Server.EncodeUri(sessionId);
      let path = "/api/session/" + enc + "/message?limit=" + DURATION_PAGE_LIMIT + "&order=desc";
      const projected = [];
      let failed = false;
      let cursor = "";
      let pages = 0;
      for (; pages < DURATION_MAX_PAGES; pages++) {
        const json = await fetchPage(path, 30);
        if (!json || !Array.isArray(json.data)) {
          failed = true;
          break;
        }
        for (let i = 0; i < json.data.length; i++) {
          const item = projectMessage(json.data[i]);
          if (item) projected.push(item);
        }
        cursor = json.cursor && typeof json.cursor.next === "string" ? json.cursor.next : "";
        if (!cursor) break;
        path =
          "/api/session/" + enc + "/message?limit=" + DURATION_PAGE_LIMIT + "&cursor=" + Server.EncodeUri(cursor);
      }
      if (failed || cursor) return;
      if (disposed) return;
      const stats = computeTotalDuration(projected);
      const result = {
        terminalId: stats.terminalId,
        lastUsedId: stats.lastUsedId,
        seconds: stats.seconds,
        rounds: stats.rounds,
        requests: stats.requests,
      };
      durationCache.set(sessionId, result);
      while (durationCache.size > 24) {
        const oldest = durationCache.keys().next().value;
        if (oldest == null) break;
        durationCache.delete(oldest);
      }
      if (sessionId === currentSessionId) {
        durationStats = result;
        changed.Fire();
      }
    } catch (_) {
      // Keep the previous duration when the local server is unavailable.
    } finally {
      durationScanInFlight = false;
      durationScanKey = "";
      if (!disposed && durationScanPending) {
        const next = durationScanPending;
        durationScanPending = null;
        queueDurationScan(next.sessionId, next.terminalId);
      } else if (disposed && key) {
        durationScanPending = null;
      }
    }
  }

  function syncDurationScan(sessionId) {
    const terminalId = latestTerminalId(newestMessages);
    const cached = durationCache.get(sessionId);
    if (cached && cached.terminalId === terminalId) {
      if (sessionId === currentSessionId && durationStats !== cached) {
        durationStats = cached;
        return true;
      }
      return false;
    }
    queueDurationScan(sessionId, terminalId);
    return false;
  }

  function resetRoute(sessionId) {
    const next = sessionId || "";
    if (next === currentSessionId) return;
    currentSessionId = next;
    newestMessages = [];
    sessionTotals = null;
    durationStats = next ? durationCache.get(next) || null : null;
    durationScanPending = null;
    lastFetchAt = 0;
    lastBusy = false;
    busySince = 0;
    pollPending = false;
    fetchSeq += 1;
    if (fetchTimer != null) fetchTimer = cancel(fetchTimer);
    if (refreshTimer != null) refreshTimer = cancel(refreshTimer);
    if (tickTimer != null) tickTimer = cancel(tickTimer);
    if (popoverWatch != null) popoverWatch = cancel(popoverWatch);
    if (activePill) {
      activePill = "";
      try {
        Popover.Close();
      } catch (_) {
        // Ignore.
      }
    }
  }

  function trackBusy(session) {
    const busy = isBusy(session);
    if (busy && !lastBusy) {
      const created = session && session.usageCreated ? session.usageCreated : 0;
      const current = now();
      busySince = created > 0 && current - created > 0 && current - created < 3600000 ? created : current;
    }
    if (!busy) busySince = 0;
    lastBusy = busy;
    return busy;
  }

  async function runFetch(sessionId, seq) {
    if (disposed || pollInFlight) {
      if (pollInFlight) pollPending = true;
      return;
    }
    if (!sessionId || sessionId !== currentSessionId) return;
    pollInFlight = true;
    try {
      const enc = Server.EncodeUri(sessionId);
      const sessionPromise = Server.RequestAsync("GET", "/api/session/" + enc, null, { timeout: 10 }).catch(
        () => null,
      );
      const firstPage = await fetchPage(
        "/api/session/" + enc + "/message?limit=" + PAGE_LIMIT + "&order=desc",
        15,
      );
      let newest = [];
      let gotMessages = false;
      if (firstPage && Array.isArray(firstPage.data)) {
        gotMessages = true;
        newest = firstPage.data.slice();
        let cursor =
          firstPage.cursor && typeof firstPage.cursor.next === "string" ? firstPage.cursor.next : "";
        let pages = 1;
        while (cursor && pages < MAX_PAGES && !pagesEnough(newest)) {
          const next = await fetchPage(
            "/api/session/" + enc + "/message?limit=" + PAGE_LIMIT + "&cursor=" + Server.EncodeUri(cursor),
            15,
          );
          if (!next || !Array.isArray(next.data)) break;
          for (let i = 0; i < next.data.length; i++) newest.push(next.data[i]);
          pages++;
          cursor = next.cursor && typeof next.cursor.next === "string" ? next.cursor.next : "";
        }
      }
      const sessionResponse = await sessionPromise;
      if (disposed || seq !== fetchSeq || sessionId !== currentSessionId) return;
      let updated = false;
      if (gotMessages) {
        newestMessages = newest;
        updated = true;
      }
      if (sessionResponse && sessionResponse.ok) {
        const json = responseJson(sessionResponse);
        const totals = json ? parseSessionTokens(json) : null;
        if (totals) {
          sessionTotals = totals;
          updated = true;
        }
      }
      if (syncDurationScan(sessionId)) updated = true;
      if (updated) {
        lastFetchAt = now();
        changed.Fire();
      }
    } catch (_) {
      // Keep the previous values when the local server is unavailable.
    } finally {
      pollInFlight = false;
      if (pollPending && !disposed) {
        pollPending = false;
        scheduleFetch(currentSessionId);
      }
    }
  }

  function scheduleFetch(sessionId) {
    const sid = sessionId || currentSessionId;
    if (disposed || !sid) return;
    const minGap = 1000;
    const wait = Math.max(0, minGap - (now() - lastFetchAt));
    if (wait > 0) {
      if (fetchTimer == null) {
        fetchTimer = task.delay(wait / 1000, () => {
          fetchTimer = null;
          if (!disposed) scheduleFetch(currentSessionId);
        });
      }
      return;
    }
    const seq = ++fetchSeq;
    task.spawn(runFetch, sid, seq);
  }

  function ensureTick() {
    if (disposed || tickTimer != null) return;
    if (lastBusy) {
      tickTimer = task.delay(1, tick);
    }
  }

  function tick() {
    tickTimer = null;
    if (disposed) return;
    const session = currentSessionId ? Sessions.Get(currentSessionId) : null;
    const busy = trackBusy(session);
    changed.Fire();
    if (busy) {
      scheduleFetch(currentSessionId);
      ensureTick();
    }
  }

  function refreshNow() {
    if (disposed) return;
    lastRefreshAt = now();
    const session = currentSessionId ? Sessions.Get(currentSessionId) : null;
    const busy = trackBusy(session);
    changed.Fire();
    scheduleFetch(currentSessionId);
    if (busy) ensureTick();
  }

  function scheduleRefresh() {
    if (disposed) return;
    const wait = Math.max(0, 1000 - (now() - lastRefreshAt));
    if (wait <= 0) {
      refreshNow();
      return;
    }
    if (refreshTimer == null) {
      refreshTimer = task.delay(wait / 1000, () => {
        refreshTimer = null;
        refreshNow();
      });
    }
  }

  function activate(sessionId) {
    if (!sessionId) {
      resetRoute("");
      return;
    }
    if (sessionId !== currentSessionId) resetRoute(sessionId);
    const session = Sessions.Get(sessionId);
    trackBusy(session);
    ensureTick();
    scheduleFetch(sessionId);
  }

  function popoverIdForPill(pill) {
    if (pill === "speed") return POPOVER_SPEED;
    if (pill === "duration") return POPOVER_DURATION;
    if (pill === "model") return POPOVER_MODEL;
    if (pill === "context") return POPOVER_CONTEXT;
    return POPOVER_REQUESTS;
  }

  function anchorKeyForPill(pill) {
    if (pill === "speed") return PILL_SPEED;
    if (pill === "duration") return PILL_DURATION;
    if (pill === "model") return MODEL_PILL_KEY;
    if (pill === "context") return PILL_CONTEXT;
    return PILL_REQUESTS;
  }

  function isPopoverOpen(id) {
    try {
      return !!Popover.IsOpen(id);
    } catch (_) {
      return false;
    }
  }

  function watchPopover() {
    if (disposed || !activePill || popoverWatch != null) return;
    popoverWatch = task.delay(0.15, () => {
      popoverWatch = null;
      if (disposed || !activePill) return;
      const id = popoverIdForPill(activePill);
      if (isPopoverOpen(id)) {
        watchPopover();
        return;
      }
      activePill = "";
      changed.Fire();
    });
  }

  function togglePill(pill) {
    if (disposed) return;
    const id = popoverIdForPill(pill);
    const open = activePill === pill && isPopoverOpen(id);
    if (open) {
      try {
        Popover.Close();
      } catch (_) {
        // Ignore.
      }
      activePill = "";
      changed.Fire();
      return;
    }
    const anchorKey = anchorKeyForPill(pill);
    try {
      Popover.Open({
        id,
        anchorKey,
        triggerKey: anchorKey,
        side: "top",
        align: pill === "duration" || pill === "model" || pill === "context" ? "end" : "start",
        gap: 8,
      });
      activePill = pill;
    } catch (_) {
      activePill = "";
    }
    changed.Fire();
    watchPopover();
  }

  Sessions.RoutedChanged.Connect(() => {
    const routed = Sessions.Routed();
    resetRoute(routed && routed.id ? routed.id : "");
    if (currentSessionId) activate(currentSessionId);
    else changed.Fire();
  });

  Sessions.Changed.Connect((session) => {
    const routed = Sessions.Routed();
    const routedId = routed && routed.id ? routed.id : "";
    if (routedId && routedId !== currentSessionId) resetRoute(routedId);
    if (session && session.id === currentSessionId) trackBusy(session);
    scheduleRefresh();
  });

  const eventNames = [
    "session.execution",
    "session.step.ended",
    "session.usage",
    "session.updated",
    "session.idle",
    "message.updated",
  ];
  for (let i = 0; i < eventNames.length; i++) {
    Server.OnEvent(eventNames[i]).Connect(scheduleRefresh);
  }

  try {
    if (Theme && Theme.Changed && Theme.Changed.Connect) {
      Theme.Changed.Connect(() => changed.Fire());
    }
  } catch (_) {
    // Theme changes simply redraw later.
  }

  ctx.Disposing.Connect(() => {
    disposed = true;
    fetchTimer = cancel(fetchTimer);
    tickTimer = cancel(tickTimer);
    refreshTimer = cancel(refreshTimer);
    popoverWatch = cancel(popoverWatch);
    if (activePill) {
      activePill = "";
      try {
        Popover.Close();
      } catch (_) {
        // Ignore.
      }
    }
  });

  function themeColors() {
    let dark = false;
    try {
      dark = !!Theme.IsDark();
    } catch (_) {
      dark = false;
    }
    return {
      card: ui.hex(dark ? "#202124ff" : "#f4f5f6ff"),
      cardBorder: ui.hex(dark ? "#ffffff1f" : "#e0e3e7ff"),
      divider: ui.hex(dark ? "#ffffff1a" : "#e3e6e9ff"),
      pillFill: ui.hex(dark ? "#ffffff12" : "#f1f2f2ff"),
      pillBorder: ui.hex(dark ? "#ffffff24" : "#d9dbddff"),
    };
  }

  // Context usage colors: normal (success), >=70% warning, >=90% danger.
  function contextColors(percent) {
    if (percent == null) return { icon: "icon-base", text: "text-muted", tone: "neutral" };
    if (percent >= 90) return { icon: "status-danger", text: "status-danger", tone: "danger" };
    if (percent >= 70) return { icon: "status-warning", text: "status-warning", tone: "warning" };
    return { icon: "status-success", text: "text-muted", tone: "success" };
  }

  function headerRow(iconName, title, rightText, iconColor, rightColor) {
    return ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
      ui.row({ gap: 6, align: "center" }, [
        ui.icon(iconName, { size: 14, color: iconColor || "text-chrome" }),
        ui.text(title, {
          size: 13,
          weight: "semibold",
          lineHeight: 16,
          tracking: -0.04,
          color: "text-chrome",
          noWrap: true,
        }),
        ui.icon("chevron-up", { size: 11, color: "text-muted" }),
      ]),
      ui.text(rightText, {
        size: 13,
        weight: "semibold",
        lineHeight: 16,
        tracking: -0.04,
        color: rightColor || "text-chrome",
        tabular: true,
        noWrap: true,
        shrink: false,
      }),
    ]);
  }

  function metricRow(label, value) {
    return ui.row({ w: "full", h: 25, align: "center", justify: "between", gap: 16 }, [
      ui.text(label, {
        size: 12,
        weight: "regular",
        lineHeight: 16,
        tracking: -0.02,
        color: "text-muted",
        noWrap: true,
        shrink: true,
        minW: 0,
      }),
      ui.text(value, {
        size: 12,
        weight: "semibold",
        lineHeight: 16,
        tracking: -0.02,
        color: "text-chrome",
        tabular: true,
        noWrap: true,
        shrink: false,
      }),
    ]);
  }

  function card(c, children) {
    return ui.col(
      {
        w: 302,
        radius: 8,
        fill: c.card,
        border: c.cardBorder,
        borderWidth: 1,
        shadow: "floating",
        px: 15,
        pt: 14,
        pb: 11,
      },
      children,
    );
  }

  function tabBox(c, items, value, onChange) {
    const tabWidth = (100 / items.length).toFixed(4) + "%";
    return ui.box(
      {
        w: "full",
        mt: 10,
        mb: 10,
        p: 2,
        radius: 8,
        fill: c.pillFill,
        border: c.pillBorder,
        borderWidth: 1,
      },
      [
        ui.row(
          { w: "full", gap: 0, align: "center" },
          items.map((item) => {
            const active = item.id === value;
            return ui.row(
              {
                key: item.id,
                role: "tab",
                label: item.label,
                w: tabWidth,
                grow: 1,
                h: 28,
                radius: 6,
                align: "center",
                justify: "center",
                fill: active ? "accent-subtle" : undefined,
                hover: active ? undefined : "surface-hover",
                press: active ? undefined : "surface-press",
                hoverTransition: "instant",
                onPress: () => onChange({ value: item.id }),
              },
              [
                ui.text(item.label, {
                  size: 12,
                  weight: active ? "semibold" : "medium",
                  lineHeight: 16,
                  color: active ? "text-chrome" : "text-muted",
                  noWrap: true,
                }),
              ],
            );
          }),
        ),
      ],
    );
  }

  function dividerBox(c) {
    return ui.box({ w: "full", mt: 8 }, [ui.box({ w: "full", h: 1, fill: c.divider })]);
  }

  function buildSpeedCard(c, session, nowMs, busy) {
    const newest = newestMessages;
    const request = computeLatestRequest(newest);
    const turn = computeTurn(newest, nowMs, busy);
    const live = state.speedTab === "live";
    const rightText = live
      ? "最近速度 " + formatSpeed(request.recentSpeed)
      : "输出速度 " + formatSpeed(turn.tps);
    const rows = live
      ? [
          ["请求耗时", formatDuration(request.durationMs)],
          ["首字延迟", formatDuration(request.ttftMs)],
          ["模型调用速度", formatSpeed(request.callSpeed)],
          ["本次输出", request.has ? formatCount(request.output) + " tok" : "\u2014 tok"],
        ]
      : [
          ["本轮耗时", formatDuration(turn.elapsedMs)],
          ["平均首字延迟", formatDuration(turn.avgTtftMs)],
          ["模型调用速度", formatSpeed(turn.callSpeed)],
          ["本轮输出吞吐", formatSpeed(turn.throughput)],
        ];
    const items = [
      { id: "live", label: "实时" },
      { id: "turn", label: "本轮对话" },
    ];
    return card(c, [
      headerRow("gauge", "会话统计", rightText, "accent"),
      dividerBox(c),
      tabBox(c, items, state.speedTab, (event) => {
        const value = event && typeof event.value === "string" ? event.value : "";
        if ((value === "live" || value === "turn") && state.speedTab !== value) {
          state.speedTab = value;
          changed.Fire();
        }
      }),
      ...rows.map((row) => metricRow(row[0], row[1])),
    ]);
  }

  function selectedTurnTotals(turn) {
    if (!turn || !turn.has) return EMPTY_TOTALS;
    return makeTotals(turn.uncached, turn.cacheRead, turn.output);
  }

  function selectedTokenTotals(request, turn) {
    if (state.tokenTab === "turn") return selectedTurnTotals(turn);
    if (state.tokenTab === "session") return sessionTotals || EMPTY_TOTALS;
    if (!request.has) return EMPTY_TOTALS;
    return makeTotals(request.uncached, request.cacheRead, request.output);
  }

  function buildRequestsCard(c, nowMs, busy) {
    const newest = newestMessages;
    const request = computeLatestRequest(newest);
    const turn = computeTurn(newest, nowMs, busy);
    const totals = selectedTokenTotals(request, turn);
    const rightText = totals.has ? formatCount(totals.total) + " tok" : "\u2014 tok";
    const rows = [
      ["缓存命中", totals.has ? formatHit(totals.hit) : "\u2014"],
      ["未缓存输入", totals.has ? formatCount(totals.uncached) + " tok" : "\u2014 tok"],
      ["缓存读取", totals.has ? formatCount(totals.cacheRead) + " tok" : "\u2014 tok"],
      ["输出", totals.has ? formatCount(totals.output) + " tok" : "\u2014 tok"],
    ];
    const items = [
      { id: "request", label: "最近请求" },
      { id: "turn", label: "本轮对话" },
      { id: "session", label: "整个会话" },
    ];
    return card(c, [
      headerRow("database", "最近请求", rightText, "status-info"),
      dividerBox(c),
      tabBox(c, items, state.tokenTab, (event) => {
        const value = event && typeof event.value === "string" ? event.value : "";
        if (
          (value === "request" || value === "turn" || value === "session") &&
          state.tokenTab !== value
        ) {
          state.tokenTab = value;
          changed.Fire();
        }
      }),
      ...rows.map((row) => metricRow(row[0], row[1])),
    ]);
  }

  function renderSpeedPopover(view) {
    if (disposed) return null;
    const sid = currentSessionId || (Sessions.Routed() && Sessions.Routed().id) || "";
    if (!sid) return null;
    const session = Sessions.Get(sid);
    const nowMs = now();
    const busy = isBusy(session);
    const version = [
      "usage-speed-popover",
      sid,
      changed.Version(),
      state.speedTab,
      newestMessages.length,
      session ? session.version || 0 : 0,
      busy ? 1 : 0,
    ].join(":");
    return view.Memo("usage-speed-popover", version, () => buildSpeedCard(themeColors(), session, nowMs, busy));
  }

  function renderRequestsPopover(view) {
    if (disposed) return null;
    const sid = currentSessionId || (Sessions.Routed() && Sessions.Routed().id) || "";
    if (!sid) return null;
    const session = Sessions.Get(sid);
    const nowMs = now();
    const busy = isBusy(session);
    const version = [
      "usage-requests-popover",
      sid,
      changed.Version(),
      state.tokenTab,
      newestMessages.length,
      sessionTotals ? sessionTotals.total : -1,
      session ? session.version || 0 : 0,
      busy ? 1 : 0,
    ].join(":");
    return view.Memo("usage-requests-popover", version, () => buildRequestsCard(themeColors(), nowMs, busy));
  }

  function buildDurationCard(c, stats) {
    const durationText = stats ? formatChineseDuration(stats.seconds) : "\u2014";
    const roundsText = stats ? String(stats.rounds) : "\u2014";
    const requestsText = stats ? String(stats.requests) : "\u2014";
    return card(c, [
      headerRow("clock", "本对话总耗时", durationText, "status-warning"),
      dividerBox(c),
      metricRow("已计时轮次", roundsText),
      metricRow("请求次数", requestsText),
    ]);
  }

  function renderDurationPopover(view) {
    if (disposed) return null;
    const sid = currentSessionId || (Sessions.Routed() && Sessions.Routed().id) || "";
    if (!sid) return null;
    const session = Sessions.Get(sid);
    const live = currentDuration(newestMessages, now(), isBusy(session));
    const version = [
      "usage-duration-popover",
      sid,
      changed.Version(),
      live ? live.seconds : -1,
      live ? live.rounds : -1,
      live ? live.requests : -1,
    ].join(":");
    return view.Memo("usage-duration-popover", version, () => buildDurationCard(themeColors(), live));
  }

  function modelHeaderRow(busy, statusText) {
    const titleProps = {
      size: 13,
      weight: "semibold",
      lineHeight: 16,
      tracking: -0.04,
      color: "text-chrome",
      noWrap: true,
    };
    return ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
      ui.row({ gap: 6, align: "center" }, [
        ui.box({ w: 7, h: 7, radius: 3.5, fill: busy ? "status-success" : "icon-weak" }),
        ui.text("模型状态", titleProps),
      ]),
      ui.text(statusText, {
        size: 13,
        weight: "semibold",
        lineHeight: 16,
        tracking: -0.04,
        color: "text-chrome",
        tabular: true,
        noWrap: true,
        shrink: false,
      }),
    ]);
  }

  function buildModelCard(c, status, busy) {
    return card(c, [
      modelHeaderRow(busy, busy ? "生成中" : "空闲"),
      dividerBox(c),
      metricRow("供应商名称", status.providerName),
      metricRow("模型名称", status.modelName),
      metricRow("接入端点", "--"),
      metricRow("分组倍率", "--"),
      metricRow("当前余额", "--"),
    ]);
  }

  function renderModelPopover(view) {
    if (disposed) return null;
    const sid = currentSessionId || (Sessions.Routed() && Sessions.Routed().id) || "";
    if (!sid) return null;
    const session = Sessions.Get(sid);
    const busy = isBusy(session);
    const status = resolveModelStatus(session);
    const version = [
      "usage-model-popover",
      sid,
      changed.Version(),
      busy ? 1 : 0,
      status.providerId,
      status.modelId,
    ].join(":");
    return view.Memo("usage-model-popover", version, () => buildModelCard(themeColors(), status, busy));
  }

  function pillTrigger(anchorKey, open, c, iconName, text, help, onPress, iconColor, textColor) {
    return ui.row(
      {
        key: anchorKey,
        role: "button",
        label: help,
        help,
        helpSide: "top",
        align: "center",
        gap: 5,
        px: 8,
        h: 25,
        radius: 6,
        fill: open ? c.pillFill : undefined,
        hover: open ? undefined : "surface-hover",
        press: "surface-press",
        border: open ? c.pillBorder : undefined,
        borderWidth: open ? 1 : 0,
        hoverTransition: "instant",
        shrink: true,
        onPress,
      },
      [
        ui.icon(iconName, { size: 13, color: iconColor || "text-muted" }),
        ui.text(text, {
          size: 12,
          weight: "medium",
          lineHeight: 16,
          color: textColor || "text-muted",
          tabular: true,
          noWrap: true,
          shrink: false,
        }),
      ],
    );
  }

  function buildContextCard(c, info) {
    const colors = contextColors(info.percent);
    const percentText = info.percent == null ? "\u2014" : info.percent + "%";
    const usedText = info.hasUsage ? formatCount(info.total) + " tok" : "\u2014";
    const limitText = info.limit > 0 ? formatTokens(info.limit) + " tok" : "\u2014";
    const remainText =
      info.hasUsage && info.limit > 0 ? formatCount(Math.max(0, info.limit - info.total)) + " tok" : "\u2014";
    const showBar = info.hasUsage && info.limit > 0;
    const percentColor = colors.tone === "success" ? "text-chrome" : colors.text;
    return card(c, [
      headerRow("circle", "上下文占用", percentText, colors.icon, percentColor),
      dividerBox(c),
      ...(showBar
        ? [
            ui.box({ w: "full", mt: 10, mb: 4 }, [
              ui.progressBar({
                w: "full",
                value: Math.min(Math.max(0, info.total), info.limit),
                max: info.limit,
                tone: colors.tone,
              }),
            ]),
          ]
        : []),
      metricRow("已用", usedText),
      metricRow("窗口", limitText),
      metricRow("剩余", remainText),
    ]);
  }

  function renderContextPopover(view) {
    if (disposed) return null;
    const sid = currentSessionId || (Sessions.Routed() && Sessions.Routed().id) || "";
    if (!sid) return null;
    const session = Sessions.Get(sid);
    const info = computeContext(session);
    const version = [
      "usage-context-popover",
      sid,
      changed.Version(),
      session ? session.version || 0 : 0,
      info.hasUsage ? 1 : 0,
      info.total,
      info.limit,
      info.percent,
    ].join(":");
    return view.Memo("usage-context-popover", version, () => buildContextCard(themeColors(), info));
  }

  function renderStatus(view, sessionId, compact) {
    if (disposed) return null;
    if (!sessionId) return null;
    if (sessionId !== currentSessionId) activate(sessionId);
    const session = Sessions.Get(sessionId);
    if (!session) return null;
    const busy = isBusy(session);
    const nowMs = now();
    const liveDuration = currentDuration(newestMessages, nowMs, busy);
    const version = [
      "statusbar",
      sessionId,
      changed.Version(),
      session.version || 0,
      session.messagesVersion || 0,
      busy ? 1 : 0,
      compact ? 1 : 0,
      newestMessages.length,
      activePill,
      state.speedTab,
      state.tokenTab,
      liveDuration ? liveDuration.seconds : -1,
      liveDuration ? liveDuration.rounds : -1,
      liveDuration ? liveDuration.requests : -1,
    ].join(":");
    return view.Memo("usage-statusbar", version, () => {
      const c = themeColors();
      const newest = newestMessages;
      const request = computeLatestRequest(newest);
      const turn = computeTurn(newest, nowMs, busy);
      const info = computeContext(session);
      const speedOpen = activePill === "speed" && isPopoverOpen(POPOVER_SPEED);
      const requestsOpen = activePill === "requests" && isPopoverOpen(POPOVER_REQUESTS);
      const durationOpen = activePill === "duration" && isPopoverOpen(POPOVER_DURATION);
      const contextOpen = activePill === "context" && isPopoverOpen(POPOVER_CONTEXT);
      const speedValue = state.speedTab === "live" ? request.recentSpeed : turn.tps;
      const totals = selectedTokenTotals(request, turn);
      const tokenText = totals.has
        ? formatTokens(totals.total) + " tok · 缓存命中 " + formatHit(totals.hit)
        : "\u2014 tok · 缓存命中 \u2014";
      const durationText = liveDuration ? formatChineseDuration(liveDuration.seconds) : "\u2014";
      const totalDurationText = "总耗时 " + durationText;
      const contextPercent = info.percent == null ? "\u2014%" : info.percent + "%";
      const contextLimit = info.limit > 0 ? formatTokens(info.limit) : "\u2014";
      const contextText = contextPercent + " · " + contextLimit;
      const ctxColors = contextColors(info.percent);
      return ui.row({ w: "full", gap: 8, align: "center", justify: "center", wrap: true, px: 2, py: 2 }, [
        pillTrigger(
          PILL_SPEED,
          speedOpen,
          c,
          "gauge",
          formatSpeed(speedValue),
          "点击查看会话统计（实时 / 本轮对话）",
          () => togglePill("speed"),
          "accent",
        ),
        pillTrigger(
          PILL_REQUESTS,
          requestsOpen,
          c,
          "database",
          tokenText,
          "点击查看最近请求、本轮对话和整个会话的 token 明细",
          () => togglePill("requests"),
          "status-info",
        ),
        pillTrigger(
          PILL_DURATION,
          durationOpen,
          c,
          "clock",
          totalDurationText,
          "本对话总耗时：每轮用时取整到秒后相加，进行中的轮次实时计时，不含轮次间空闲；点击查看已计时轮次与请求次数",
          () => togglePill("duration"),
          "status-warning",
        ),
        pillTrigger(
          PILL_CONTEXT,
          contextOpen,
          c,
          "circle",
          contextText,
          "点击查看上下文占用（已用 / 窗口 / 剩余 token）",
          () => togglePill("context"),
          ctxColors.icon,
          ctxColors.text,
        ),
      ]);
    });
  }

  function latestInputCreated(newest) {
    for (let i = 0; i < newest.length; i++) {
      const message = newest[i];
      if (message && (message.type === "user" || message.type === "synthetic")) {
        const created = timeOpt(message, "created");
        if (created != null) return created;
      }
    }
    return 0;
  }

  function renderGenerating(view, sessionId) {
    if (disposed || !sessionId) return null;
    if (sessionId !== currentSessionId) activate(sessionId);
    const session = Sessions.Get(sessionId);
    if (!session) return null;
    const busy = isBusy(session);
    const nowMs = now();
    const status = resolveModelStatus(session);
    const start = busy ? latestInputCreated(newestMessages) || busySince : 0;
    const elapsed = busy && start > 0 ? Math.max(0, Math.floor((nowMs - start) / 1000)) : 0;
    const version = [
      "statusbar-gen",
      sessionId,
      changed.Version(),
      session.version || 0,
      busy ? 1 : 0,
      busySince,
      status.providerId,
      status.modelId,
      elapsed,
    ].join(":");
    return view.Memo("usage-statusbar-generating", version, () => {
      const c = themeColors();
      const open = activePill === "model" && isPopoverOpen(POPOVER_MODEL);
      const label = busy ? "正在生成 " + displayModelName(session) + " · " + elapsed + "s" : "空闲";
      return ui.row({ w: "full", align: "center", justify: "end", px: 4, py: 1 }, [
        ui.row(
          {
            key: MODEL_PILL_KEY,
            role: "button",
            label: "模型状态：" + (busy ? "生成中" : "空闲"),
            help: "点击查看模型状态",
            helpSide: "top",
            align: "center",
            gap: 5,
            px: 8,
            h: 25,
            radius: 6,
            fill: c.pillFill,
            border: c.pillBorder,
            borderWidth: 1,
            hover: open ? undefined : "surface-hover",
            press: "surface-press",
            hoverTransition: "instant",
            shrink: true,
            onPress: () => togglePill("model"),
          },
          [
            ui.box({ w: 7, h: 7, radius: 3.5, fill: busy ? "status-success" : "icon-weak" }),
            ui.text(label, {
              size: 12,
              weight: "medium",
              lineHeight: 16,
              color: "text-muted",
              tabular: true,
              noWrap: true,
              shrink: false,
            }),
          ],
        ),
      ]);
    });
  }

  ctx.AddPopover({
    id: POPOVER_SPEED,
    title: "会话统计",
    render: (view) => renderSpeedPopover(view),
  });

  ctx.AddPopover({
    id: POPOVER_REQUESTS,
    title: "最近请求",
    render: (view) => renderRequestsPopover(view),
  });

  ctx.AddPopover({
    id: POPOVER_DURATION,
    title: "本对话总耗时",
    render: (view) => renderDurationPopover(view),
  });

  ctx.AddPopover({
    id: POPOVER_MODEL,
    title: "模型状态",
    render: (view) => renderModelPopover(view),
  });

  ctx.AddPopover({
    id: POPOVER_CONTEXT,
    title: "上下文占用",
    render: (view) => renderContextPopover(view),
  });

  ctx.AddSlot({
    id: "usage-statusbar-bottom",
    at: "window.bottom",
    order: 20,
    render: (view, props) => {
      if (!props.sessionId) return null;
      return renderStatus(view, props.sessionId, props.width != null && props.width < 760);
    },
  });

  ctx.AddSlot({
    id: "usage-statusbar-generating",
    at: "composer.before",
    order: 20,
    render: (view, props) => {
      if (props.draft) return null;
      return renderGenerating(view, props.sessionId);
    },
  });
});
