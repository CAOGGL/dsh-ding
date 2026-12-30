/**
 * dsh-ding
 *
 * 当 Agent 完成一轮对话（状态回到 idle，不再主动输出）时，播放提示音并通过
 * Windows 通知提醒用户。v0.4.0 起提供 Web 控制面：
 *
 *   - 运行时可调设置（提示音开关 / 音量 / 音效文件 / 气泡通知开关 / 标题）
 *     通过 `GET/POST /dsh-ding/settings` 读写，持久化到 profile 的
 *     `data/dsh-ding.json`；WebUI 上的铃铛按钮即调用这些接口。
 *   - `POST /dsh-ding/test` 立即试听当前提示音（不弹通知）。
 *   - `GET/POST /dsh-ding/sounds` 列出/上传自定义音效（存到 `data/sounds/`）。
 *
 * 事件：`agent/status`（running / idle），配合三重过滤判断"整轮完成"：
 * agent 在回复中途（等待后台任务/工具间隙）会短暂进入 maintenance 相位或
 * step 间隙的 idle（status 同样是 "idle"），必须排除：① 相位必须是 idle（非
 * maintenance）；② 会话日志里最新一轮必须已 turn/end（turn/start 号 <= turn/end 号）。
 * 行为：
 *   - 真 idle 时触发完成提醒（防抖 debounceMs + 全局节流 minIntervalMs）
 *   - running 记录开始时间（通知文本带耗时）并调度"运行中提醒"
 *   - 跳过子代理（origin === "subagent"），它们只是主代理回合中间过程
 *   - tools/pre-execute 旁听 ask_user_question → 用户提问提醒（立即，文本定制）
 *
 * 配置（cordis.patch.yml 的 config，作为运行时设置的默认值）：
 *   sound: true          播放提示音（默认 true）
 *   soundFile: 'C:\\codewhale\\ding.mp3'  提示音文件（mp3/wav 等；留空则用内置“叮咚”）
 *   volume: 1.0          提示音音量 0.0~1.0（默认 1.0 = 原始音量）
 *   balloon: true        显示 Windows 通知（默认 true）
 *   title: 'DSH 完成'    通知标题
 *   debounceMs: 800      防抖毫秒数
 *   minIntervalMs: 3000  两次通知的最小间隔
 *   notifySubagents: false  是否也通知子代理完成（默认 false）
 *   quietOnViewing: true 当前会话免打扰：当 WebUI 窗口在前台（可见且有焦点）
 *                        且完成的会话正是当前正在查看的会话时静默；
 *                        切走窗口、看别的会话、或没开对话页时照常提醒
 *                        （浏览器通过 POST /dsh-ding/presence 上报前台状态与当前会话）
 *   runningNotify: true  长任务运行中提醒：任务运行超过 runningFirstAfterMs
 *                        后首次提醒，之后每 runningIntervalMs 提醒一次
 *                        （只弹 Windows 通知，不响铃——完成前不打扰）
 *   runningFirstAfterMs: 180000  运行中提醒首次延迟毫秒数（默认 3 分钟）
 *   runningIntervalMs: 300000    运行中提醒后续间隔毫秒数（默认 5 分钟）
 *   questionNotify: true 用户提问提醒：Agent 通过 ask_user_question 向你提问
 *                        （等待回答）时立即提醒（文本区别于完成通知）
 *   questionTitle: 'DSH 提问'  提问提醒的通知标题
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { basename, extname, join } from "node:path";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, watch, appendFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";

const NOTIFY_SCRIPT = fileURLToPath(new URL("../notify.ps1", import.meta.url));

/** 允许上传/列出的音效扩展名（MCI 可播放的类型）。 */
const SOUND_EXTENSIONS = new Set([".mp3", ".wav", ".mid", ".wma", ".aac", ".m4a", ".ogg", ".flac"]);

/** 音效文件的 HTTP content-type 映射（浏览器试听用）。 */
const SOUND_MIME = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mid": "audio/midi",
  ".wma": "audio/x-ms-wma",
  ".aac": "audio/aac",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac"
};

/**
 * 解析当前生效的音效文件：优先显式 soundFile，为空时按 notify.ps1 同款候选顺序
 * （服务器工作目录 / 插件目录上级 / 用户主目录）找 ding.mp3。
 * @param specified - 配置或运行时设置的 soundFile（可能为空 = 内置叮咚）。
 * @returns 存在的文件绝对路径，找不到返回 null。
 */
function resolveSoundFile(specified) {
  if (specified && existsSync(specified)) return specified;
  const candidates = [
    join(process.cwd(), "ding.mp3"),
    join(fileURLToPath(new URL("../ding.mp3", import.meta.url))),
    join(homedir(), "ding.mp3")
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** 从会话日志里折叠出最新的标题（session/title 事件）。 */
function sessionTitleOf(session) {
  const events = session?.events;
  if (!Array.isArray(events)) return void 0;
  const event = typeof events.findLast === "function"
    ? events.findLast((item) => item.type === "session/title")
    : [...events].reverse().find((item) => item.type === "session/title");
  return event?.data?.title;
}

/** 把毫秒时长格式化（中文："X 分 Y 秒"；英文："3m 12s" / "5 minutes"）。 */
function formatElapsed(ms, zh = true) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (zh) {
    if (totalSeconds < 60) return `${totalSeconds} 秒`;
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes < 60) return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
    const hours = Math.floor(minutes / 60);
    const restMinutes = minutes % 60;
    return restMinutes > 0 ? `${hours} 小时 ${restMinutes} 分` : `${hours} 小时`;
  }
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes > 0 ? `${hours}h ${restMinutes}m` : `${hours}h`;
}

/** 对话前缀（按语言）：中文「标题」/ 英文 "title"。 */
function conversationPrefix(session, zh = true) {
  const titleText = sessionTitleOf(session);
  if (zh) {
    return typeof titleText === "string" && titleText.length > 0 ? `对话「${titleText}」` : "对话";
  }
  return typeof titleText === "string" && titleText.length > 0 ? `Conversation "${titleText}"` : "Conversation";
}

/** 当前界面语言是否中文（presence 上报，默认中文）。 */
function isZh(state) {
  return state?.locale !== "en";
}

/** 通知应用名：用户自定义优先；空则按界面语言用默认名（中文默认无连字符）。 */
function notifierNameOf(state) {
  if (typeof state?.notifierName === "string" && state.notifierName.trim().length > 0) {
    return state.notifierName.trim();
  }
  return isZh(state) ? "DSH叮当通知" : "dsh-ding-notifier";
}

/** 通知标题：用户自定义（≠默认值）时用自定义值；否则按语言给默认标题。
 * mode: 'done'（默认）| 'running'（运行中提醒）| 'question'（提问）| 'approval'（工具审批）。
 * 兼容旧调用：传 true 等价于 'question'。 */
function notifyTitleOf(state, options, zh, mode = "done") {
  const m = mode === true ? "question" : mode;
  const configured = m === "question" ? state.questionTitle : m === "running" ? state.runningTitle : m === "approval" ? state.approvalTitle : state.title;
  const fallback = m === "question" ? options.questionTitle : m === "running" ? options.runningTitle : m === "approval" ? options.approvalTitle : options.title;
  if (typeof configured === "string" && configured.length > 0 && configured !== fallback) {
    return configured; // 用户自定义过，尊重用户
  }
  if (zh) {
    if (m === "question") return "DSH 提问";
    if (m === "running") return "DSH 运行中";
    if (m === "approval") return "DSH 审批";
    return "DSH 完成";
  }
  if (m === "question") return "DSH Question";
  if (m === "running") return "DSH Running";
  if (m === "approval") return "DSH Approval";
  return "DSH Done";
}

/** 宿主类型：桌面版（DeepSeek Harness，Electron 运行时）为 "desktop"，命令行 dsh web 为 "web"。
 * 桌面版的 WebUI 带 launch token 认证，浏览器打开会被 401 拦住，
 * 因此通知点击改走"应用内直达"（宿主推送 + dsh://open 聚焦），而不是打开浏览器。 */
const HOST_KIND = (process.versions?.electron || process.env.DSH_DESKTOP_NODE_EXECUTABLE) ? "desktop" : "web";

/** WebUI 地址（通知点击跳转用）。
 * 优先用浏览器请求学到的地址（Host 头，端口自适应），
 * 兜底读 webServer 服务端口（监听完成后可用；插件激活可能早于监听）。 */
function baseUrlOf(ctx, state) {
  if (typeof state?.learnedBaseUrl === "string" && state.learnedBaseUrl.length > 0) return state.learnedBaseUrl;
  const port = ctx.get?.("webServer")?.port ?? ctx.webServer?.port;
  return typeof port === "number" && Number.isFinite(port) && port > 0 ? `http://127.0.0.1:${port}` : "";
}


function spawnNotifier(ctx, args) {
  const child = spawn("powershell.exe", args, {
    windowsHide: true,
    stdio: "ignore"
  });
  child.on("error", (error) => {
    ctx.logger.warn(`dsh-ding: 无法启动通知进程: ${String(error)}`);
  });
  child.unref?.();
}

/**
 * 定位本插件的持久化数据目录。
 * 优先用 cordis 配置树锚点（web profile 下即 profile 目录），
 * 兜底按 DSH_HOME 环境变量或 ~/.dsh 推算。
 */
function resolveDataDir(ctx) {
  if (typeof ctx.baseUrl === "string") {
    const anchored = join(ctx.baseUrl, "data");
    if (existsSync(join(ctx.baseUrl, "cordis.yml")) || existsSync(join(ctx.baseUrl, "package.json"))) return anchored;
  }
  const env = process.env.DSH_HOME;
  const home = typeof env === "string" && env.trim().length > 0 ? env : join(homedir(), ".dsh");
  return join(home, "profiles", "web", "data");
}

/** 简单 JSON 响应。 */
function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

/** 读取请求体（文本）。 */
async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

export default function dshNotifyDone(ctx, config = {}) {
  const options = {
    sound: config.sound !== false,
    balloon: config.balloon !== false,
    title: typeof config.title === "string" && config.title.length > 0 ? config.title : "DSH 完成",
    soundFile: typeof config.soundFile === "string" && config.soundFile.length > 0 ? config.soundFile : "",
    volume: Number.isFinite(Number(config.volume)) ? Math.max(0, Math.min(1, Number(config.volume))) : 1,
    debounceMs: Math.max(0, Number(config.debounceMs) || 0) || 800,
    minIntervalMs: Math.max(0, Number(config.minIntervalMs) || 0) || 3000,
    notifySubagents: config.notifySubagents === true,
    quietOnViewing: config.quietOnViewing !== false,
    runningNotify: config.runningNotify !== false,
    runningFirstAfterMs: Math.max(0, Number(config.runningFirstAfterMs) || 0) || 180000,
    runningIntervalMs: Math.max(0, Number(config.runningIntervalMs) || 0) || 300000,
    questionNotify: config.questionNotify !== false,
    questionTitle: typeof config.questionTitle === "string" && config.questionTitle.length > 0 ? config.questionTitle : "DSH 提问",
    runningTitle: typeof config.runningTitle === "string" && config.runningTitle.length > 0 ? config.runningTitle : "DSH 运行中",
    approvalNotify: config.approvalNotify !== false,
    approvalTitle: typeof config.approvalTitle === "string" && config.approvalTitle.length > 0 ? config.approvalTitle : "DSH 审批",
    notifierName: typeof config.notifierName === "string" ? config.notifierName : ""
  };

  // ---------------- 通知函数组（定义在插件函数体内：引用本闭包的 runningTimers 等） ----------------

  /** 渲染自定义通知模板：{title}=会话标题 {prefix}=对话前缀 {elapsed}=耗时 {question}=问题文本 {tool}=工具名。 */
  function renderTemplate(template, vars) {
    let out = template;
    out = out.split("{title}").join(vars.title ?? "");
    out = out.split("{prefix}").join(vars.prefix ?? "");
    out = out.split("{elapsed}").join(vars.elapsed ?? "");
    out = out.split("{question}").join(vars.question ?? "");
    out = out.split("{tool}").join(vars.tool ?? "");
    return out;
  }

  /** 启动一个隐藏的 powershell 进程执行 notify.ps1（提示音 + 通知）。 */
  function notify(ctx, session, options, state) {
    if (state.sound === false && state.balloon === false) return; // 全部关闭，无事可做
    if (state.quietOnViewing && state.foreground && state.activeSession && session?.id === state.activeSession) {
      return; // 正在查看的会话完成了：用户正盯着它，不打扰
    }
    const zh = isZh(state);
    const elapsedMs = runningSince.get(session?.id);
    const hasElapsed = typeof elapsedMs === "number" && elapsedMs > 0 && Date.now() - elapsedMs >= 1000;
    const elapsedText = hasElapsed ? formatElapsed(Date.now() - elapsedMs, zh) : "";
    const prefix = conversationPrefix(session, zh);
    const template = typeof state.doneTemplate === "string" ? state.doneTemplate.trim() : "";
    const text = template.length > 0
      ? renderTemplate(template, { title: sessionTitleOf(session) ?? "", prefix, elapsed: elapsedText })
      : zh
        ? `${prefix}已完成${hasElapsed ? `，用时 ${elapsedText}` : ""}，可以查看回复了`
        : `${prefix} finished${hasElapsed ? ` (took ${elapsedText})` : ""} — check the reply`;
    const args = [
      "-NoProfile", "-ExecutionPolicy", "Bypass",
      "-WindowStyle", "Hidden",
      "-File", NOTIFY_SCRIPT,
      "-AppName", notifierNameOf(state),
      "-Title", notifyTitleOf(state, options, zh),
      "-Text", text
    ];
    if (state.sound !== false) {
      if (state.soundFile) args.push("-SoundFile", state.soundFile);
      args.push("-Volume", String(state.volume));
    } else {
      args.push("-NoSound");
    }
    if (state.balloon === false) args.push("-NoToast");
    // 通知点击跳转：携带会话 id 与 WebUI 地址（notify.ps1 据此生成跳转链接）
    const baseUrl = baseUrlOf(ctx, state);
    if (baseUrl && session?.id) {
      args.push("-SessionId", session.id, "-BaseUrl", baseUrl);
      args.push("-HostKind", HOST_KIND);
    }
    spawnNotifier(ctx, args);
  }
  
  /** 试听提示音：只播放声音，不弹任何通知。静音时无事可做。 */
  function playTest(ctx, state) {
    if (state.sound === false) return; // 已静音，试听无意义
    const args = [
      "-NoProfile", "-ExecutionPolicy", "Bypass",
      "-WindowStyle", "Hidden",
      "-File", NOTIFY_SCRIPT,
      "-SoundOnly"
    ];
    if (state.soundFile) args.push("-SoundFile", state.soundFile);
    args.push("-Volume", String(state.volume));
    spawnNotifier(ctx, args);
  }
  
  /**
   * 长任务"运行中"提醒：只弹 Windows 通知、不响铃（完成前不打扰用户）。
   * 触发时机由 scheduleRunning 控制（首次 runningFirstAfterMs，之后每 runningIntervalMs）。
   */
  function notifyRunning(ctx, session, options, state, elapsedMs) {
    const zh = isZh(state);
    const prefix = conversationPrefix(session, zh);
    const elapsedText = formatElapsed(elapsedMs, zh);
    const template = typeof state.runningTemplate === "string" ? state.runningTemplate.trim() : "";
    const text = template.length > 0
      ? renderTemplate(template, { title: sessionTitleOf(session) ?? "", prefix, elapsed: elapsedText })
      : zh
        ? `${prefix}已运行 ${elapsedText}，任务仍在进行中`
        : `${prefix} has been running for ${elapsedText}, still in progress`;
    const args = [
      "-NoProfile", "-ExecutionPolicy", "Bypass",
      "-WindowStyle", "Hidden",
      "-File", NOTIFY_SCRIPT,
      "-AppName", notifierNameOf(state),
      "-Title", notifyTitleOf(state, options, zh, "running"),
      "-Text", text,
      "-NoSound" // 运行中提醒一律不响铃
    ];
    if (state.balloon === false) args.push("-NoToast");
    const baseUrl = baseUrlOf(ctx, state);
    if (baseUrl && session?.id) {
      args.push("-SessionId", session.id, "-BaseUrl", baseUrl);
      args.push("-HostKind", HOST_KIND);
    }
    spawnNotifier(ctx, args);
  }
  
  /**
   * "用户提问"提醒：Agent 调用 ask_user_question 等待你回答时立即提醒。
   * 文本区别于完成通知：对话「xxx」需要你回答一个问题：<问题内容>。
   */
  function notifyQuestion(ctx, agent, options, state, questionText) {
    if (state.questionNotify === false) return;
    if (state.sound === false && state.balloon === false) return; // 全部关闭，无事可做
    if (state.quietOnViewing && state.foreground && state.activeSession && agent?.id === state.activeSession) {
      return; // 正在查看这个会话：提问框已经显示在页面里，不打扰
    }
    const zh = isZh(state);
    const prefix = agent?.id ? conversationPrefix(agent.session ?? agent, zh) : (zh ? "对话" : "Conversation");
    const trimmed = typeof questionText === "string" ? questionText.trim() : "";
    const template = typeof state.questionTemplate === "string" ? state.questionTemplate.trim() : "";
    const text = template.length > 0
      ? renderTemplate(template, { title: agent?.session ? sessionTitleOf(agent.session) ?? "" : "", prefix, question: trimmed })
      : trimmed.length > 0
        ? (zh ? `${prefix}需要你回答一个问题：${trimmed}` : `${prefix} needs your answer: ${trimmed}`)
        : (zh ? `${prefix}需要你回答一个问题` : `${prefix} needs your answer`);
    const args = [
      "-NoProfile", "-ExecutionPolicy", "Bypass",
      "-WindowStyle", "Hidden",
      "-File", NOTIFY_SCRIPT,
      "-AppName", notifierNameOf(state),
      "-Title", notifyTitleOf(state, options, zh, "question"),
      "-Text", text
    ];
    if (state.sound !== false) {
      if (state.soundFile) args.push("-SoundFile", state.soundFile);
      args.push("-Volume", String(state.volume));
    } else {
      args.push("-NoSound");
    }
    if (state.balloon === false) args.push("-NoToast");
    const baseUrl = baseUrlOf(ctx, state);
    if (baseUrl && agent?.id) {
      args.push("-SessionId", agent.id, "-BaseUrl", baseUrl);
      args.push("-HostKind", HOST_KIND);
    }
    spawnNotifier(ctx, args);
  }

  /**
   * "工具审批"提醒：Agent 的工具调用等待你批准（approval/request）时立即提醒。
   * 文本模板支持 {tool}=工具名 {title}=会话标题 {prefix}=对话前缀；点击通知直达会话审批。
   * 审批决策在 WebUI 内完成（Win11 toast 按钮激活不可用，不添加通知按钮）。
   */
  function toolNameOf(req) {
    return typeof req?.toolName === "string" && req.toolName.length > 0
      ? req.toolName
      : (typeof req?.tool === "string" && req.tool.length > 0
        ? req.tool
        : (typeof req?.name === "string" && req.name.length > 0 ? req.name : (typeof req?.toolIdentity === "string" ? req.toolIdentity : "")));
  }

  function notifyApproval(ctx, agent, req, options, state) {
    if (state.approvalNotify === false) return;
    if (state.sound === false && state.balloon === false) return; // 全部关闭，无事可做
    if (state.quietOnViewing && state.foreground && state.activeSession && agent?.id === state.activeSession) {
      return; // 正在查看这个会话：审批框已经显示在页面里，不打扰
    }
    const zh = isZh(state);
    const toolName = toolNameOf(req);
    const prefix = agent?.id ? conversationPrefix(agent.session ?? agent, zh) : (zh ? "对话" : "Conversation");
    const template = typeof state.approvalTemplate === "string" ? state.approvalTemplate.trim() : "";
    const text = template.length > 0
      ? renderTemplate(template, { title: agent?.session ? sessionTitleOf(agent.session) ?? "" : "", prefix, tool: toolName })
      : (zh
        ? `${prefix}需要你批准工具${toolName ? `「${toolName}」` : ""}，点我去处理`
        : `${prefix} needs your approval for tool${toolName ? ` "${toolName}"` : ""}`);
    const args = [
      "-NoProfile", "-ExecutionPolicy", "Bypass",
      "-WindowStyle", "Hidden",
      "-File", NOTIFY_SCRIPT,
      "-AppName", notifierNameOf(state),
      "-Title", notifyTitleOf(state, options, zh, "approval"),
      "-Text", text
    ];
    if (state.sound !== false) {
      if (state.soundFile) args.push("-SoundFile", state.soundFile);
      args.push("-Volume", String(state.volume));
    } else {
      args.push("-NoSound");
    }
    if (state.balloon === false) args.push("-NoToast");
    const baseUrl = baseUrlOf(ctx, state);
    if (baseUrl && agent?.id) {
      args.push("-SessionId", agent.id, "-BaseUrl", baseUrl);
      args.push("-HostKind", HOST_KIND);
    }
    spawnNotifier(ctx, args);
  }
  
  /** 清除某会话的运行中提醒定时器（turn/end、会话销毁时调用）。 */
  function clearRunningTimers(sessionId) {
    const timers = runningTimers.get(sessionId);
    if (!timers) return;
    clearTimeout(timers.first);
    if (timers.interval) clearInterval(timers.interval);
    runningTimers.delete(sessionId);
  }
  
  /** 为某会话调度运行中提醒：首次延迟后提醒，之后按固定间隔重复。 */
  function scheduleRunning(ctx, sessionId, session, options, state) {
    clearRunningTimers(sessionId);
    if (!state.notifySubagents && session?.header?.origin === "subagent") return; // 子代理运行是主代理回合的一部分，不单独提醒
    const start = runningSince.get(sessionId);
    if (typeof start !== "number") return; // 没记录到开始时间（插件启动前已在跑），不调度
    const fire = () => {
      // 每次触发都读当前设置：开关/前台状态随时可能变化（运行中提醒跟随运行时的 runningNotify）
      if (state.runningNotify === false || state.balloon === false) return;
      if (state.quietOnViewing && state.foreground && state.activeSession && sessionId === state.activeSession) {
        return; // 正在查看的会话运行中：用户正盯着它，不打扰
      }
      // 低优先级：队列忙或刚发过通知时跳过本次（下一次定时还会来），不占关键通知的队位
      scheduleNotification(() => notifyRunning(ctx, session, options, state, Date.now() - start), true);
    };
    const timers = { first: null, interval: null };
    // 首次提醒用 setTimeout 链（后续间隔每次从 state 读取，支持运行时改间隔）
    const armNext = () => {
      timers.interval = setTimeout(() => {
        fire();
        armNext();
      }, Math.max(0, Number(state.runningIntervalMs) || 300000));
    };
    timers.first = setTimeout(() => {
      fire();
      armNext();
    }, Math.max(0, Number(state.runningFirstAfterMs) || 180000));
    runningTimers.set(sessionId, timers);
  }


  // ---------------- 运行时设置（铃铛按钮读写） ----------------
  const dataDir = resolveDataDir(ctx);
  const settingsFile = join(dataDir, "dsh-ding.json");
  const soundsDir = join(dataDir, "sounds");

  /** 当前生效设置：config 为默认值，runtime 覆盖层（持久化 JSON）优先。
   * 所有可配置项都进 state：高级设置面板可即时读写全部参数。 */
  const state = {
    sound: options.sound,
    balloon: options.balloon,
    title: options.title,
    soundFile: options.soundFile,
    volume: options.volume,
    quietOnViewing: options.quietOnViewing,
    runningNotify: options.runningNotify,
    runningFirstAfterMs: options.runningFirstAfterMs,
    runningIntervalMs: options.runningIntervalMs,
    questionNotify: options.questionNotify,
    questionTitle: options.questionTitle,
    runningTitle: options.runningTitle,
    approvalNotify: options.approvalNotify,
    approvalTitle: options.approvalTitle,
    notifierName: options.notifierName,
    notifySubagents: options.notifySubagents,
    debounceMs: options.debounceMs,
    minIntervalMs: options.minIntervalMs,
    doneTemplate: "",      // 自定义完成通知文本模板（空 = 默认）；支持 {title}/{prefix}/{elapsed}
    runningTemplate: "",   // 自定义运行中提醒文本模板（空 = 默认）；支持 {title}/{prefix}/{elapsed}
    questionTemplate: "",  // 自定义提问通知文本模板（空 = 默认）；支持 {title}/{prefix}/{question}
    approvalTemplate: "",  // 自定义工具审批通知文本模板（空 = 默认）；支持 {title}/{prefix}/{tool}
    foreground: false,     // 瞬时状态（不持久化）：WebUI 页面是否在前台，由客户端上报
    activeSession: null,   // 瞬时状态（不持久化）：客户端当前正在查看的会话 id，由客户端上报
    learnedBaseUrl: "",    // 瞬时状态（不持久化）：从浏览器请求 Host 头学到的 WebUI 地址
    locale: "zh"           // 瞬时状态（不持久化）：WebUI 当前语言（zh/en），决定通知文本语言
  };

  // ---------------- 通知点击"应用内直达会话"（桌面版） ----------------
  // 桌面版（DeepSeek Harness）的 WebUI 带 launch token 认证，浏览器直接打开会被 401 拦住，
  // 因此改由宿主把会话 id 推给已连接的客户端（SSE），客户端就地切换会话，不经过浏览器。
  const OPEN_TTL_MS = 150000;   // 待处理打开请求的有效期：客户端可能稍后才连上
  const openStreams = new Set();// 已连接的事件流（SSE 响应对象）
  let pendingOpen = null;       // { sessionId, at }：最近一次要打开的会话

  /** 向一个事件流写入"打开会话"消息（SSE 默认 message 事件，客户端用 onmessage 收）。 */
  function writeOpen(stream, sessionId) {
    stream.write(`data: ${JSON.stringify({ type: "open", sessionId })}\n\n`);
  }

  /** 广播"打开会话"给所有在线客户端；写失败的流直接丢弃。
   *  已送达就清掉待处理请求：否则客户端重连/刷新会再跳一次同一个会话。 */
  function broadcastOpen(sessionId) {
    for (const stream of openStreams) {
      try { writeOpen(stream, sessionId); } catch { openStreams.delete(stream); }
    }
    if (openStreams.size > 0) pendingOpen = null;
  }

  /** 把持久化设置合并进 state（只覆盖持久化字段，保留前台/会话/语言等瞬时字段）。
   * 启动加载与文件热重载共用。 */
  function applyPersisted(saved) {
    if (!saved || typeof saved !== "object") return;
    if (typeof saved.sound === "boolean") state.sound = saved.sound;
    if (typeof saved.balloon === "boolean") state.balloon = saved.balloon;
    if (typeof saved.title === "string" && saved.title.length > 0) state.title = saved.title;
    if (typeof saved.soundFile === "string") state.soundFile = saved.soundFile;
    if (Number.isFinite(Number(saved.volume))) state.volume = Math.max(0, Math.min(1, Number(saved.volume)));
    if (typeof saved.quietOnViewing === "boolean") state.quietOnViewing = saved.quietOnViewing;
    if (typeof saved.runningNotify === "boolean") state.runningNotify = saved.runningNotify;
    if (Number.isFinite(Number(saved.runningFirstAfterMs))) state.runningFirstAfterMs = Math.max(0, Number(saved.runningFirstAfterMs));
    if (Number.isFinite(Number(saved.runningIntervalMs))) state.runningIntervalMs = Math.max(0, Number(saved.runningIntervalMs));
    if (typeof saved.questionNotify === "boolean") state.questionNotify = saved.questionNotify;
    if (typeof saved.questionTitle === "string" && saved.questionTitle.length > 0) state.questionTitle = saved.questionTitle;
    if (typeof saved.runningTitle === "string" && saved.runningTitle.length > 0) state.runningTitle = saved.runningTitle;
    if (typeof saved.notifySubagents === "boolean") state.notifySubagents = saved.notifySubagents;
    if (Number.isFinite(Number(saved.debounceMs))) state.debounceMs = Math.max(0, Number(saved.debounceMs));
    if (Number.isFinite(Number(saved.minIntervalMs))) state.minIntervalMs = Math.max(0, Number(saved.minIntervalMs));
    if (typeof saved.doneTemplate === "string") state.doneTemplate = saved.doneTemplate;
    if (typeof saved.runningTemplate === "string") state.runningTemplate = saved.runningTemplate;
    if (typeof saved.questionTemplate === "string") state.questionTemplate = saved.questionTemplate;
    if (typeof saved.approvalTemplate === "string") state.approvalTemplate = saved.approvalTemplate;
    if (typeof saved.approvalNotify === "boolean") state.approvalNotify = saved.approvalNotify;
    if (typeof saved.approvalTitle === "string" && saved.approvalTitle.length > 0) state.approvalTitle = saved.approvalTitle;
    if (typeof saved.notifierName === "string") state.notifierName = saved.notifierName;
  }

  try {
    if (existsSync(settingsFile)) {
      applyPersisted(JSON.parse(readFileSync(settingsFile, "utf8")));
    }
  } catch (error) {
    ctx.logger.warn(`dsh-ding: 读取运行时设置失败（忽略）: ${String(error)}`);
  }

  /** 文件热重载标志：自己持久化写文件时置位，避免触发无谓重载。 */
  let selfWrite = false;

  function persistSettings() {
    try {
      mkdirSync(dataDir, { recursive: true });
      selfWrite = true;
      writeFileSync(settingsFile, JSON.stringify({
        sound: state.sound,
        balloon: state.balloon,
        title: state.title,
        soundFile: state.soundFile,
        volume: state.volume,
        quietOnViewing: state.quietOnViewing,
        runningNotify: state.runningNotify,
        runningFirstAfterMs: state.runningFirstAfterMs,
        runningIntervalMs: state.runningIntervalMs,
        questionNotify: state.questionNotify,
        questionTitle: state.questionTitle,
        runningTitle: state.runningTitle,
        notifySubagents: state.notifySubagents,
        debounceMs: state.debounceMs,
        minIntervalMs: state.minIntervalMs,
        doneTemplate: state.doneTemplate,
        runningTemplate: state.runningTemplate,
        questionTemplate: state.questionTemplate,
        approvalNotify: state.approvalNotify,
        approvalTitle: state.approvalTitle,
        approvalTemplate: state.approvalTemplate,
        notifierName: state.notifierName
      }, null, 2), "utf8");
      // 写完后释放标志（watch 事件在事件循环中异步触发，此时已复位则重载也无害）
      setTimeout(() => { selfWrite = false; }, 600);
    } catch (error) {
      ctx.logger.warn(`dsh-ding: 保存运行时设置失败: ${String(error)}`);
    }
  }

  // ---------------- 设置文件热重载 ----------------
  // 直接编辑 data/dsh-ding.json 也能即时生效（300ms 防抖，避免编辑器多事件抖动）：
  // 仅重载持久化字段，保留前台/当前会话/语言等瞬时状态；解析失败或自身写入时跳过。
  let reloadTimer = null;
  try {
    const watcher = watch(settingsFile, () => {
      if (selfWrite) return;
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        try {
          if (existsSync(settingsFile)) {
            applyPersisted(JSON.parse(readFileSync(settingsFile, "utf8")));
            ctx.logger.info("dsh-ding: 设置文件已热重载");
          }
        } catch { /* 文件写入中或损坏，等待下一次事件 */ }
      }, 300);
    });
    watcher.unref?.();
  } catch (error) {
    ctx.logger.warn(`dsh-ding: 设置文件监听不可用（热重载关闭）: ${String(error)}`);
  }

  function settingsSnapshot() {
    return {
      sound: state.sound,
      balloon: state.balloon,
      title: state.title,
      soundFile: state.soundFile,
      volume: state.volume,
      quietOnViewing: state.quietOnViewing,
      runningNotify: state.runningNotify,
      runningFirstAfterMs: state.runningFirstAfterMs,
      runningIntervalMs: state.runningIntervalMs,
      questionNotify: state.questionNotify,
      questionTitle: state.questionTitle,
      runningTitle: state.runningTitle,
      notifySubagents: state.notifySubagents,
      debounceMs: state.debounceMs,
      minIntervalMs: state.minIntervalMs,
      doneTemplate: state.doneTemplate,
      runningTemplate: state.runningTemplate,
      questionTemplate: state.questionTemplate,
      approvalNotify: state.approvalNotify,
      approvalTitle: state.approvalTitle,
      approvalTemplate: state.approvalTemplate,
      notifierName: state.notifierName,
      // 各标题的配置默认值（客户端据此判断"未自定义"，切换语言时显示语言化默认标题）
      defaults: {
        title: options.title,
        runningTitle: options.runningTitle,
        questionTitle: options.questionTitle,
        approvalTitle: options.approvalTitle,
        notifierNameZh: "DSH叮当通知",
        notifierNameEn: "dsh-ding-notifier"
      }
    };
  }

  /** 应用一次设置更新（只更新出现的字段），并持久化。 */
  function applySettings(patch) {
    if (typeof patch.sound === "boolean") state.sound = patch.sound;
    if (typeof patch.balloon === "boolean") state.balloon = patch.balloon;
    if (typeof patch.title === "string" && patch.title.length > 0) state.title = patch.title;
    if (typeof patch.soundFile === "string") state.soundFile = patch.soundFile;
    if (patch.volume !== void 0 && Number.isFinite(Number(patch.volume))) {
      state.volume = Math.max(0, Math.min(1, Number(patch.volume)));
    }
    if (typeof patch.quietOnViewing === "boolean") state.quietOnViewing = patch.quietOnViewing;
    if (typeof patch.runningNotify === "boolean") state.runningNotify = patch.runningNotify;
    if (patch.runningFirstAfterMs !== void 0 && Number.isFinite(Number(patch.runningFirstAfterMs))) {
      state.runningFirstAfterMs = Math.max(0, Number(patch.runningFirstAfterMs));
    }
    if (patch.runningIntervalMs !== void 0 && Number.isFinite(Number(patch.runningIntervalMs))) {
      state.runningIntervalMs = Math.max(0, Number(patch.runningIntervalMs));
    }
    if (typeof patch.questionNotify === "boolean") state.questionNotify = patch.questionNotify;
    if (typeof patch.questionTitle === "string" && patch.questionTitle.length > 0) state.questionTitle = patch.questionTitle;
    if (typeof patch.runningTitle === "string" && patch.runningTitle.length > 0) state.runningTitle = patch.runningTitle;
    if (typeof patch.notifySubagents === "boolean") state.notifySubagents = patch.notifySubagents;
    if (patch.debounceMs !== void 0 && Number.isFinite(Number(patch.debounceMs))) {
      state.debounceMs = Math.max(0, Number(patch.debounceMs));
    }
    if (patch.minIntervalMs !== void 0 && Number.isFinite(Number(patch.minIntervalMs))) {
      state.minIntervalMs = Math.max(0, Number(patch.minIntervalMs));
    }
    if (typeof patch.doneTemplate === "string") state.doneTemplate = patch.doneTemplate;
    if (typeof patch.runningTemplate === "string") state.runningTemplate = patch.runningTemplate;
    if (typeof patch.questionTemplate === "string") state.questionTemplate = patch.questionTemplate;
    if (typeof patch.approvalTemplate === "string") state.approvalTemplate = patch.approvalTemplate;
    if (typeof patch.approvalNotify === "boolean") state.approvalNotify = patch.approvalNotify;
    if (typeof patch.approvalTitle === "string" && patch.approvalTitle.length > 0) state.approvalTitle = patch.approvalTitle;
    if (typeof patch.notifierName === "string") state.notifierName = patch.notifierName;
    persistSettings();
    return settingsSnapshot();
  }

  // ---------------- 前台状态（presence）超时复位 ----------------
  // 浏览器每 30s 心跳上报；超过 60s 无上报（浏览器关闭/断网/页面销毁）则复位为"不在前台"，
  // 避免残留 true 导致完成任务永远不提醒。
  let presenceTimer = null;
  function touchPresence() {
    if (presenceTimer) clearTimeout(presenceTimer);
    presenceTimer = setTimeout(() => { state.foreground = false; }, 60000);
  }

  /** 音效清单：内置“叮咚” + data/sounds 下的音频文件。 */  function listSounds() {
    const items = [{ id: "builtin", name: "内置叮咚", path: "" }];
    try {
      if (existsSync(soundsDir)) {
        for (const file of readdirSync(soundsDir)) {
          if (SOUND_EXTENSIONS.has(extname(file).toLowerCase())) {
            items.push({ id: file, name: file, path: join(soundsDir, file) });
          }
        }
      }
    } catch (error) {
      ctx.logger.warn(`dsh-ding: 扫描音效目录失败: ${String(error)}`);
    }
    return items;
  }

  // ---------------- Web 控制面（铃铛按钮的 API） ----------------
  try {
    if (typeof ctx.webServer?.register === "function") {
      ctx.webServer.register({
        kind: "prefix",
        path: "/dsh-ding",
        // DSH 0.4.0-rc.1 起 webServer 模块路由默认要浏览器登录 cookie（auth: "required"），
        // 而通知点击脚本（PowerShell）与网页端都依赖本插件的 API 能直接访问；
        // 显式声明 anonymous 恢复 0.2.x 的开放语义（旧版会忽略该字段）。
        // 敏感的 /dsh-ding/activate 另有本机回环 + application/json 校验。
        auth: "anonymous",
        handler: async (req, res) => {
          const url = new URL(req.url ?? "/", "http://dsh-ding");
          const route = url.pathname.replace(/^\/dsh-ding\/?/, "");
          // 从请求 Host 头学习 WebUI 地址（通知点击跳转用，端口自适应）
          if (!state.learnedBaseUrl && typeof req.headers?.host === "string" && req.headers.host.length > 0) {
            state.learnedBaseUrl = `http://${req.headers.host}`;
          }
          try {
            if (req.method === "GET" && route === "settings") {
              return json(res, 200, { ok: true, value: settingsSnapshot() });
            }
            if (req.method === "POST" && route === "settings") {
              const patch = JSON.parse(await readBody(req) || "{}");
              return json(res, 200, { ok: true, value: applySettings(patch) });
            }
            if (route === "approval-decision") {
              // （已废弃：审批按钮/审批页已移除，决策在 WebUI 内完成）保留空实现避免 404 噪音
              return json(res, 200, { ok: true, decided: false });
            }
            if (req.method === "POST" && route === "presence") {              // 浏览器上报前台状态/当前会话/界面语言（瞬时，不持久化）：
              // quietOnViewing 据此决定"正在查看的会话完成/运行中"是否静默；
              // locale 决定通知文本语言（中/英）
              const body = JSON.parse(await readBody(req) || "{}");
              if (typeof body.foreground === "boolean") state.foreground = body.foreground;
              if (typeof body.sessionId === "string" && body.sessionId.length > 0) {
                state.activeSession = body.sessionId;
              } else if ("sessionId" in body) {
                state.activeSession = null;
              }
              if (typeof body.locale === "string" && body.locale.length > 0) {
                state.locale = body.locale.toLowerCase().startsWith("zh") ? "zh" : "en";
              }
              touchPresence();
              return json(res, 200, { ok: true });
            }
            if (req.method === "GET" && route === "events") {
              // 客户端事件流（SSE）：桌面版点击通知时，宿主通过它推送"打开会话"
              res.writeHead(200, {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-store",
                "connection": "keep-alive"
              });
              res.write("retry: 3000\n\n");
              openStreams.add(res);
              // 客户端可能在点击之后才连上（页面刚打开）——连上即补发仍有效的待处理请求，并消费掉
              if (pendingOpen && Date.now() - pendingOpen.at < OPEN_TTL_MS) {
                writeOpen(res, pendingOpen.sessionId);
                pendingOpen = null;
              }
              const drop = () => { openStreams.delete(res); };
              req.on("close", drop);
              res.on("close", drop);
              return;
            }
            if (req.method === "POST" && route === "activate") {
              // 通知点击（桌面版路径）：记住会话 id 并推给在线客户端，不打开浏览器。
              // 只收本机回环 + application/json：否则任意网页都能对本机服务做 CSRF 式跳转。
              // 回环判定覆盖整个 127.0.0.0/8（而非只认 127.0.0.1）：
              // Windows/Linux 上 127.0.0.2、127.13.37.9 等同为本机，本地代理/转发常会用到；
              // "127." 前缀要求点紧跟其后，因此 1270.0.0.1 之类的非法串不会被误放行。
              const remote = req.socket?.remoteAddress ?? "";
              const loopback = remote === "::1" || remote.startsWith("127.") || remote.startsWith("::ffff:127.");
              if (!loopback) return json(res, 403, { ok: false, error: "仅接受本机请求" });
              const contentType = String(req.headers?.["content-type"] ?? "").toLowerCase();
              if (!contentType.startsWith("application/json")) {
                return json(res, 415, { ok: false, error: "content-type 必须是 application/json" });
              }
              let body = {};
              try { body = JSON.parse(await readBody(req) || "{}"); } catch { return json(res, 400, { ok: false, error: "请求体必须是 JSON" }); }
              const sessionId = typeof body.session === "string" ? body.session.trim() : "";
              if (!sessionId) return json(res, 400, { ok: false, error: "session 不能为空" });
              pendingOpen = { sessionId, at: Date.now() };
              broadcastOpen(sessionId);
              return json(res, 200, { ok: true, clients: openStreams.size });
            }
            if (req.method === "POST" && route === "test") {
              let patch = {};
              try { patch = JSON.parse(await readBody(req) || "{}"); } catch { /* 忽略空/坏请求体 */ }
              applySettings(patch);
              playTest(ctx, state);
              return json(res, 200, { ok: true });
            }
            if (req.method === "GET" && route === "audio") {
              // 浏览器试听：默认返回当前生效音效；?file=<id> 可试听指定音效（列表项右侧播放按钮）
              const fileParam = url.searchParams.get("file")?.trim() || "";
              let audioPath = null;
              if (fileParam && fileParam !== "builtin") {
                const safeName = basename(fileParam);
                if (!SOUND_EXTENSIONS.has(extname(safeName).toLowerCase())) {
                  return json(res, 400, { ok: false, error: "unsupported file type" });
                }
                const candidate = join(soundsDir, safeName);
                if (existsSync(candidate)) audioPath = candidate;
              } else if (fileParam === "builtin") {
                audioPath = resolveSoundFile("");
              } else {
                audioPath = resolveSoundFile(state.soundFile);
              }
              if (!audioPath) return json(res, 404, { ok: false, error: "no sound file" });
              const mime = SOUND_MIME[extname(audioPath).toLowerCase()] ?? "application/octet-stream";
              const body = await readFile(audioPath);
              res.writeHead(200, {
                "content-type": mime,
                "content-length": body.length,
                "cache-control": "no-store"
              });
              res.end(body);
              return;
            }
            if (req.method === "GET" && route === "sounds") {
              return json(res, 200, { ok: true, items: listSounds() });
            }
            if (req.method === "POST" && route === "sounds") {
              const body = JSON.parse(await readBody(req) || "{}");
              const name = typeof body.name === "string" ? body.name.trim() : "";
              const dataBase64 = typeof body.dataBase64 === "string" ? body.dataBase64 : "";
              if (!name || !dataBase64) return json(res, 400, { ok: false, error: "name 与 dataBase64 均不能为空" });
              const ext = extname(name).toLowerCase();
              if (!SOUND_EXTENSIONS.has(ext)) return json(res, 400, { ok: false, error: `不支持的文件类型 ${ext || "(无扩展名)"}` });
              const safeBase = basename(name, ext).replace(/[^\w\u4e00-\u9fa5-]+/g, "_").slice(0, 40) || "sound";
              const fileName = `sound-${Date.now()}-${safeBase}${ext}`;
              mkdirSync(soundsDir, { recursive: true });
              writeFileSync(join(soundsDir, fileName), Buffer.from(dataBase64, "base64"));
              return json(res, 200, { ok: true, items: listSounds(), soundFile: join(soundsDir, fileName) });
            }
              if (req.method === "POST" && route === "test-notify") {
                const body = JSON.parse(await readBody(req) || "{}");
                const type = typeof body.type === "string" ? body.type : "";
                const allowedTypes = new Set(["done", "running", "question", "approval"]);
                if (!allowedTypes.has(type)) return json(res, 400, { ok: false, error: "unknown type" });
                const zh = isZh(state);
                const testId = `dsh-ding-test:${type}`;
                const fakeSession = {
                  id: testId,
                  events: [{ type: "session/title", data: { title: zh ? "测试会话" : "Test Session" } }]
                };
                const testState = { ...state, sound: true, balloon: true, quietOnViewing: false, runningNotify: true, questionNotify: true, approvalNotify: true };
                const fakeAgent = { id: testId, session: fakeSession };
                if (type === "done") {
                  notify(ctx, fakeSession, options, testState);
                } else if (type === "running") {
                  notifyRunning(ctx, fakeSession, options, testState, 180000);
                } else if (type === "question") {
                  notifyQuestion(ctx, fakeAgent, options, testState, zh ? "这是一个测试问题" : "This is a test question");
                } else if (type === "approval") {
                  notifyApproval(ctx, fakeAgent, { toolName: zh ? "测试工具" : "Test Tool" }, options, testState);
                }
                const report = {
                  time: new Date().toISOString(),
                  type,
                  config: settingsSnapshot()
                };
                try {
                  mkdirSync(dataDir, { recursive: true });
                  appendFileSync(join(dataDir, "dsh-ding-test.log"), JSON.stringify(report) + "\n", "utf8");
                } catch { /* 测试日志写失败不影响通知 */ }
                return json(res, 200, { ok: true, value: { type, testId, config: report.config } });
              }
              return json(res, 404, { ok: false, error: "not found" });
          } catch (error) {
            ctx.logger.warn(`dsh-ding: API 处理失败 (${req.method} ${url.pathname}): ${String(error)}`);
            return json(res, 500, { ok: false, error: String(error) });
          }
        }
      });
      ctx.logger.info(`dsh-ding: Web 控制面已挂载 /dsh-ding（设置文件: ${settingsFile}）`);
    } else {
      ctx.logger.info("dsh-ding: 当前环境无 webServer，控制面未挂载（通知功能正常）");
    }
  } catch (error) {
    ctx.logger.warn(`dsh-ding: 挂载 Web 控制面失败: ${String(error)}`);
  }

  // 插件卸载/重载时关闭仍打开的 SSE 事件流，避免连接泄漏
  try {
    ctx.effect?.(() => () => {
      for (const stream of openStreams) {
        try { stream.end(); } catch { /* 忽略已关闭的流 */ }
      }
      openStreams.clear();
    }, "dsh-ding: open streams");
  } catch { /* 环境不支持 effect 时忽略 */ }

  // ---------------- 完成通知 ----------------
  // agent/status idle 的可靠判断：agent 在回复中途（等待后台任务等）会短暂进入
  // maintenance 相位（status 同样为 "idle"），必须排除；另外 turn 进行中也可能
  // 出现 step 间隙的 idle——用会话日志里最新 turn/start 与 turn/end 的编号判断
  // 最新一轮是否真正结束。三项都通过才是"整轮对话彻底完成"。
  const pending = new Map();
  const runningSince = new Map();  // agent.id -> 开始运行时间戳（计算耗时用）
  const runningTimers = new Map(); // agent.id -> { first, interval }（运行中提醒定时器）
  let lastFired = 0;

  // ---------------- 通知调度队列（v1.1.3） ----------------
  // minIntervalMs 只用来错开通知节奏，不再丢弃事件：
  // 完成 / 提问 / 审批属于必须送达的提醒，间隔不够就排队延后发送；
  // 运行中提醒是低优先级进度播报，队列繁忙或刚发过通知时直接跳过本次（下一次定时还会来）。
  // 背景：四类通知原本共用一个 lastFired 且间隔内直接丢弃——
  // 例如 A 会话刚完成，1 秒后 B 会话请求审批，B 的提醒就会静默消失。
  const notifyQueue = [];   // 待发通知（闭包），FIFO
  let notifyTimer = null;

  /** 把一条通知放进队列；lowPriority=true 表示高峰期允许丢弃（运行中提醒）。 */
  function scheduleNotification(fire, lowPriority = false) {
    if (lowPriority && (notifyQueue.length > 0 || Date.now() - lastFired < state.minIntervalMs)) return;
    if (notifyQueue.length >= 100) notifyQueue.shift(); // 极端堆积保护（正常用量远达不到）
    notifyQueue.push(fire);
    pumpNotifications();
  }

  /** 按 minIntervalMs 的节奏依次发出队列里的通知。 */
  function pumpNotifications() {
    if (notifyTimer) return;
    while (notifyQueue.length > 0) {
      const wait = state.minIntervalMs - (Date.now() - lastFired);
      if (wait > 0) {
        notifyTimer = setTimeout(() => { notifyTimer = null; pumpNotifications(); }, wait);
        return;
      }
      const fire = notifyQueue.shift();
      lastFired = Date.now();
      try { fire(); } catch (error) { ctx.logger.warn(`dsh-ding: 通知发送失败: ${String(error)}`); }
    }
  }

  /** 最新一轮是否已结束：events 中最新 turn/start 号 == 最新 turn/end 号。 */
  function isTurnComplete(session) {
    const events = session?.events;
    if (!Array.isArray(events)) return true; // 无日志可查时按完成处理
    let lastStart = -1;
    let lastEnd = -1;
    for (const item of events) {
      if (item.type === "turn/start") {
        const turn = item.data?.turn;
        if (typeof turn === "number") lastStart = turn;
      } else if (item.type === "turn/end") {
        const turn = item.data?.turn;
        if (typeof turn === "number") lastEnd = turn;
      }
    }
    return lastStart <= lastEnd;
  }

    ctx.on("agent/status", ({ agent, status }) => {
    try {
      if (status === "running") {
        if (!agent?.id) return;
        // 记录开始时间并调度"运行中提醒"（长任务）
        runningSince.set(agent.id, Date.now());
        scheduleRunning(ctx, agent.id, agent.session ?? agent, options, state);
        return;
      }
      if (status !== "idle") return;
      clearRunningTimers(agent?.id);
      // 相位过滤：maintenance（等待后台任务/提问）与其它非 idle 相位都不是"完成"
      if (agent?.phase?.kind !== "idle") { return; }
      if (agent?.phase?.kind === "maintenance") { return; }
      if (!state.notifySubagents && agent?.session?.header?.origin === "subagent") { return; }
      const turnDone = isTurnComplete(agent?.session);
      if (!turnDone) return; // 最新一轮还在进行中（step 间隙的假 idle）
      const existing = pending.get(agent.id);
      if (existing) clearTimeout(existing);
      pending.set(agent.id, setTimeout(() => {
        pending.delete(agent.id);
        // 不再在间隔内丢弃：交给通知队列按 minIntervalMs 排队延后
        scheduleNotification(() => notify(ctx, agent.session ?? agent, options, state));
      }, state.debounceMs));
    } catch (error) {
      ctx.logger.warn(`dsh-ding: agent/status 处理失败: ${String(error)}`);
    }
  });

  ctx.on("agent/disposed", ({ agent }) => {
    if (!agent?.id) return;
    clearRunningTimers(agent.id);
    runningSince.delete(agent.id);
    const existing = pending.get(agent.id);
    if (existing) {
      clearTimeout(existing);
      pending.delete(agent.id);
    }
  });

  // ---------------- 用户提问提醒 ----------------
  // Agent 调用 ask_user_question 等待回答时立即提醒（不防抖；与其它提醒共用通知队列，间隔不够会延后而不是丢弃）。
  // tools/pre-execute 是 waterfall：监听器必须调用 next() 放行，否则会 veto 整条链（工具被阻塞）。
  ctx.on("tools/pre-execute", (exec, next) => {
    try {
      if (exec?.name === "ask_user_question" && state.questionNotify !== false) {
        const questions = exec.arguments?.questions;
        const first = Array.isArray(questions) ? questions[0] : null;
        const questionText = typeof first?.question === "string" ? first.question : "";
        scheduleNotification(() => notifyQuestion(ctx, exec.agent, options, state, questionText));
      }
    } catch (error) {
      ctx.logger.warn(`dsh-ding: 提问提醒失败: ${String(error)}`);
    }
    return next();
  });

  // ---------------- 工具审批提醒（通知点击后跳转对应会话，在 WebUI 里完成审批） ----------------
  // 主路径：session/event 的 approval/asked（v1.1.3 修复 Issue #2）。
  //   为什么不用 approval/request：它是 waterfall，最外层是 api-remotes 的远程回答者；
  //   只要界面（桌面版/网页版）应答了，链路就在那里结束、不会 next() 到后面的监听器——
  //   本插件注册的 approval/request 监听器于是永远收不到事件（审批提醒"从未响过"）。
  //   approval/asked 是 ApprovalService.request() 写入会话日志的持久事件，由 session/event
  //   post-commit 广播，不受谁应答影响（人工审批 / Auto review 转人工 / ACP / SDK 都能看到）。
  const approvalNotifiedAt = new Map(); // sessionId -> 最近一次弹审批通知的时间戳（两条路径去重）

  function notifyApprovalAsk(ctx, session, toolName) {
    if (state.approvalNotify === false) return;
    const sessionId = session?.id;
    if (!sessionId) return;
    const now = Date.now();
    const prev = approvalNotifiedAt.get(sessionId);
    if (typeof prev === "number" && now - prev < 2000) return; // 同一次审批两条路径都到达时只提醒一次
    if (approvalNotifiedAt.size > 200) approvalNotifiedAt.clear();
    approvalNotifiedAt.set(sessionId, now);
    scheduleNotification(() => notifyApproval(ctx, { id: sessionId, session }, { toolName }, options, state));
  }

  ctx.on("session/event", (session, event) => {
    try {
      if (event?.type !== "approval/asked") return;
      notifyApprovalAsk(ctx, session, event.data?.toolName);
    } catch (error) {
      ctx.logger.warn(`dsh-ding: 审批提醒失败: ${String(error)}`);
    }
  });

  // 兜底：若某个宿主版本没有把 approval/asked 广播成 session/event，旧的 approval/request 路径仍可用
  // （只在没有被远程应答者截胡时才会到达；与主路径按 session + 2 秒窗口去重）。
  ctx.on("approval/request", async (req, next) => {
    try {
      const agent = req?.agent;
      if (agent?.id) notifyApprovalAsk(ctx, agent.session ?? { id: agent.id }, toolNameOf(req));
    } catch (error) {
      ctx.logger.warn(`dsh-ding: 审批提醒失败: ${String(error)}`);
    }
    return next();
  });

  ctx.logger.info("dsh-ding: 已加载（对话完成时提示音 + Windows 通知；Web 铃铛控制可用）");
}
