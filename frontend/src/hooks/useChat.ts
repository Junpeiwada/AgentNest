import { useState, useCallback, useRef, useEffect } from "react";
import {
  DEFAULT_MODEL_VALUE,
  LS_MODEL_KEY,
  LS_EFFORT_KEY,
  findModel,
  normalizeEffort,
  type EffortLevel,
  type ModelInfo,
} from "../lib/modelSettings";
import {
  LS_PERMISSION_MODE_KEY,
  LS_LEGACY_AUTO_EDIT_KEYS,
  normalizePermissionMode,
  type PermissionMode,
} from "../lib/permissionMode";
import { chromeStorageKey } from "../lib/chromeSetting";
import { useClientId } from "./useClientId";

export interface StructuredPatchHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export interface AssistantPart {
  type: "text" | "tool_result";
  content: string;
  toolName?: string;
  filePath?: string;
  structuredPatch?: StructuredPatchHunk[];
  toolInput?: Record<string, unknown>;
}

export interface AssistantError {
  kind: "generic" | "limit";
  message: string;
}

export interface ImageAttachment {
  data: string;      // base64 (no data URL prefix)
  mediaType: string; // e.g. "image/png"
  preview: string;   // data URL for display
}

export interface Message {
  role: "user" | "assistant";
  content: string;
  images?: ImageAttachment[];
  parts?: AssistantPart[];
  error?: AssistantError | null;
}

export interface PendingPermission {
  requestId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  /** 「このセッション中は許可」で許可される範囲。空・未指定ならその選択肢を出さない */
  sessionRules?: string[];
}

export interface QuestionOption {
  label: string;
  description: string;
  preview?: string;
}

export interface QuestionItem {
  question: string;
  header: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

export interface PendingQuestion {
  requestId: string;
  questions: QuestionItem[];
}

export type SessionState = "idle" | "running" | "requires_action";

export interface ToolProgress {
  toolUseId: string;
  toolName: string;
  elapsedSeconds: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- SSE events have dynamic shapes
type SSEEvent = Record<string, any>;

const MAX_RECONNECT_ATTEMPTS = 3;
const RECONNECT_DELAY_MS = 1500;
const KEEPALIVE_TIMEOUT_MS = 45_000; // サーバーkeepalive(15s)の3倍

function normalizeAssistantMessage(message: Message): Message {
  if (message.role !== "assistant") return message;
  if (message.parts) return message;
  return {
    ...message,
    parts: message.content ? [{ type: "text", content: message.content }] : [],
    error: message.error ?? null,
  };
}

function updateLastAssistant(
  messages: Message[],
  updater: (message: Message) => Message
): Message[] {
  const updated = [...messages];
  const last = updated[updated.length - 1];
  if (last?.role !== "assistant") return updated;
  updated[updated.length - 1] = updater(normalizeAssistantMessage(last));
  return updated;
}

function appendAssistantText(message: Message, content: string): Message {
  if (message.role !== "assistant") return message;
  const parts = [...(message.parts ?? [])];
  const lastPart = parts[parts.length - 1];
  if (lastPart?.type === "text") {
    parts[parts.length - 1] = {
      ...lastPart,
      content: lastPart.content + content,
    };
  } else {
    parts.push({ type: "text", content });
  }
  return {
    ...message,
    content: message.content + content,
    parts,
  };
}

function appendToolResult(
  message: Message,
  toolName: string,
  content: string,
  filePath?: string,
  structuredPatch?: StructuredPatchHunk[],
  toolInput?: Record<string, unknown>
): Message {
  if (message.role !== "assistant") return message;
  return {
    ...message,
    parts: [...(message.parts ?? []), { type: "tool_result", toolName, content, filePath, structuredPatch, toolInput }],
  };
}

function setAssistantError(message: Message, error: AssistantError): Message {
  if (message.role !== "assistant") return message;
  return {
    ...message,
    error,
  };
}

export function useChat(
  initialMessages?: Message[],
  initialSessionId?: string | null,
  repoId?: string,
  initialAgentId?: string | null,
) {
  const [messages, setMessages] = useState<Message[]>(initialMessages ?? []);
  const [isLoading, setIsLoading] = useState(false);
  const [activity, setActivity] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(initialSessionId ?? null);
  const [pendingPermission, setPendingPermission] =
    useState<PendingPermission | null>(null);
  const [pendingQuestion, setPendingQuestion] =
    useState<PendingQuestion | null>(null);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [sessionState, setSessionState] = useState<SessionState | null>(null);
  const [toolProgress, setToolProgress] = useState<ToolProgress | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // マウント時自動復帰（GET /api/agents の往復を待つ）専用のAbortController。
  // sendMessage用のabortRefとは意図的に分離する。共用すると、自動復帰のfetch待ち中に
  // ユーザーがメッセージを送信した場合に、sendMessageが立てたcontrollerを自動復帰effectが
  // 後から上書きしてしまい、sendMessageのfinallyクリーンアップ（isLoading解除等）が
  // スキップされる race condition が起きる（レビュー指摘#1）。
  const autoReconnectAbortRef = useRef<AbortController | null>(null);
  const sessionIdRef = useRef<string | null>(initialSessionId ?? null);
  const forceFreshSessionRef = useRef(initialSessionId == null);
  // ブラウザ単位のclientId。サーバー側の所有者判定のため全チャット系APIに付与する。
  const clientId = useClientId();
  // 現在継続中のAgentId。SSEの `agent_id` イベントで受け取り、以降のリクエストに
  // X-Agent-Id として付与する。stateは表示・依存用、refはコールバック内での最新値参照用。
  const [agentId, setAgentId] = useState<string | null>(null);
  const agentIdRef = useRef<string | null>(null);
  const setAgentIdBoth = useCallback((next: string | null) => {
    agentIdRef.current = next;
    setAgentId(next);
  }, []);

  // --- モデル / Thinking effort 選択（Docs/仕様-モデル選択.md）---
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [selectedModel, setSelectedModelState] = useState<string>(
    () => localStorage.getItem(LS_MODEL_KEY) ?? DEFAULT_MODEL_VALUE
  );
  const [selectedEffort, setSelectedEffortState] = useState<EffortLevel | null>(
    () => (localStorage.getItem(LS_EFFORT_KEY) as EffortLevel | null) ?? null
  );
  // 実行モード（permissionMode）。保存値を正規化して復元。
  const [permissionMode, setPermissionModeState] = useState<PermissionMode>(
    () => normalizePermissionMode(localStorage.getItem(LS_PERMISSION_MODE_KEY))
  );
  // Claude in Chrome（ブラウザ操作）を使うか。使うリポジトリだけツールを増やすためリポジトリ単位で保存する。
  // リポジトリが変わると Chat ごと再マウントされるので、初期値の読み込みだけで足りる。
  const [chromeEnabled, setChromeEnabledState] = useState<boolean>(
    () => !!repoId && localStorage.getItem(chromeStorageKey(repoId)) === "1"
  );
  const chromeEnabledRef = useRef(chromeEnabled);
  useEffect(() => { chromeEnabledRef.current = chromeEnabled; }, [chromeEnabled]);
  const setChromeEnabled = useCallback((enabled: boolean) => {
    setChromeEnabledState(enabled);
    if (!repoId) return;
    if (enabled) localStorage.setItem(chromeStorageKey(repoId), "1");
    else localStorage.removeItem(chromeStorageKey(repoId));
  }, [repoId]);
  // 最新値を sendMessage / setSelectedModel から参照するための ref
  const selectedModelRef = useRef(selectedModel);
  const selectedEffortRef = useRef(selectedEffort);
  const permissionModeRef = useRef(permissionMode);
  const modelsRef = useRef(models);
  useEffect(() => { selectedModelRef.current = selectedModel; }, [selectedModel]);
  useEffect(() => { selectedEffortRef.current = selectedEffort; }, [selectedEffort]);
  useEffect(() => { permissionModeRef.current = permissionMode; }, [permissionMode]);
  useEffect(() => { modelsRef.current = models; }, [models]);

  // 旧「Auto Edit」トグルの localStorage キーを掃除（permissionMode へ移行済みの死にデータ）
  useEffect(() => {
    for (const key of LS_LEGACY_AUTO_EDIT_KEYS) localStorage.removeItem(key);
  }, []);

  // モデル一覧を取得し、保存済み選択値を検証・正規化する。
  // サーバ起動直後は prefetch 未完了で空配列が返るため、空なら有限回リトライする。
  useEffect(() => {
    let cancelled = false;
    const RETRY_DELAYS_MS = [1000, 2000, 4000]; // 空一覧だった場合の再試行間隔

    // 一覧取得を1回試みる。成功（非空）したら true、空なら false。
    const fetchOnce = async (): Promise<boolean> => {
      const res = await fetch("/api/models");
      if (!res.ok) return false;
      const data = await res.json();
      const list: ModelInfo[] = Array.isArray(data.models) ? data.models : [];
      if (cancelled) return true; // 中断時はリトライ不要
      if (list.length === 0) return false; // prefetch未完了 → リトライ対象
      setModels(list);
      // 復元値の検証: 実モデルが現一覧に無ければ「おまかせ」へフォールバック
      const restored = localStorage.getItem(LS_MODEL_KEY) ?? DEFAULT_MODEL_VALUE;
      const model = findModel(list, restored);
      const nextModel = model ? restored : DEFAULT_MODEL_VALUE;
      const nextModelInfo = model ?? findModel(list, DEFAULT_MODEL_VALUE);
      const restoredEffort = (localStorage.getItem(LS_EFFORT_KEY) as EffortLevel | null) ?? null;
      const nextEffort = normalizeEffort(nextModelInfo, restoredEffort); // 起動時復元直後も正規化
      setSelectedModelState(nextModel);
      setSelectedEffortState(nextEffort);
      localStorage.setItem(LS_MODEL_KEY, nextModel);
      if (nextEffort) localStorage.setItem(LS_EFFORT_KEY, nextEffort);
      else localStorage.removeItem(LS_EFFORT_KEY);
      return true;
    };

    (async () => {
      try {
        if (await fetchOnce()) return;
        for (const delay of RETRY_DELAYS_MS) {
          await new Promise((r) => setTimeout(r, delay));
          if (cancelled) return;
          if (await fetchOnce()) return;
        }
      } catch { /* 取得失敗時は空一覧のまま縮退（おまかせのみ） */ }
    })();
    return () => { cancelled = true; };
  }, []);

  // モデル選択（切替時に effort を正規化して永続化）
  // models は ref 経由で常に最新を参照する（クロージャに古い空配列を閉じ込めない）
  const setSelectedModel = useCallback((value: string) => {
    setSelectedModelState(value);
    localStorage.setItem(LS_MODEL_KEY, value);
    setSelectedEffortState((prevEffort) => {
      const model = findModel(modelsRef.current, value);
      const next = normalizeEffort(model, prevEffort);
      if (next) localStorage.setItem(LS_EFFORT_KEY, next);
      else localStorage.removeItem(LS_EFFORT_KEY);
      return next;
    });
  }, []);

  // effort選択（永続化）。null は「自動」＝モデルの既定に任せる
  const setSelectedEffort = useCallback((effort: EffortLevel | null) => {
    setSelectedEffortState(effort);
    if (effort) localStorage.setItem(LS_EFFORT_KEY, effort);
    else localStorage.removeItem(LS_EFFORT_KEY);
  }, []);

  // 実行モード選択（永続化）
  const setPermissionMode = useCallback((mode: PermissionMode) => {
    setPermissionModeState(mode);
    localStorage.setItem(LS_PERMISSION_MODE_KEY, mode);
  }, []);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  // アンマウント時に進行中のSSE接続を後始末する。
  // 会話の切り替え（新規会話・セッション復帰・リポジトリ変更）は RootLayout の
  // <Chat key={chatKey}> による再マウントで状態が初期化されるため、ここでリセットはしない。
  useEffect(() => () => {
    abortRef.current?.abort();
    abortRef.current = null;
    autoReconnectAbortRef.current?.abort();
    autoReconnectAbortRef.current = null;
  }, []);

  /** Parse SSE lines from a ReadableStream, calling handler for each event.
   *  onRawData is called on every reader.read() return (including keepalive). */
  const processSSEStream = useCallback(
    async (
      reader: ReadableStreamDefaultReader<Uint8Array>,
      signal: AbortSignal,
      handler: (data: SSEEvent) => void,
      onRawData?: () => void
    ) => {
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        if (signal.aborted) break;
        const { done, value } = await reader.read();
        if (done) break;

        onRawData?.();

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (signal.aborted) break;
          if (!line.startsWith("data: ")) continue;
          try {
            handler(JSON.parse(line.slice(6)));
          } catch { /* skip malformed SSE lines */ }
        }
      }
    },
    []
  );

  /** Handle a single SSE event (shared between initial connection and reconnect) */
  const handleSSEEvent = useCallback(
    (data: SSEEvent) => {
      if (data.type === "agent_id") {
        setAgentIdBoth(data.agentId);
      } else if (data.type === "session_id") {
        setSessionId(data.sessionId);
      } else if (data.type === "activity") {
        setActivity(data.activity);
      } else if (data.type === "text") {
        setActivity(null);
        setMessages((prev) =>
          updateLastAssistant(prev, (last) => appendAssistantText(last, data.content))
        );
      } else if (data.type === "tool_result") {
        setActivity(null);
        setMessages((prev) =>
          updateLastAssistant(prev, (last) =>
            appendToolResult(last, data.toolName ?? "Tool", data.content, data.filePath, data.structuredPatch, data.toolInput)
          )
        );
      } else if (data.type === "limit_error") {
        setActivity(null);
        setMessages((prev) =>
          updateLastAssistant(prev, (last) =>
            setAssistantError(last, { kind: "limit", message: data.error })
          )
        );
      } else if (data.type === "permission") {
        console.log("[PERMISSION_RECEIVED]", data.toolName, data.requestId);
        setPendingPermission({
          requestId: data.requestId,
          toolName: data.toolName,
          toolInput: data.toolInput,
          sessionRules: data.sessionRules,
        });
      } else if (data.type === "question") {
        console.log("[QUESTION_RECEIVED]", data.requestId);
        setPendingQuestion({
          requestId: data.requestId,
          questions: data.questions,
        });
      } else if (data.type === "session_state") {
        setSessionState(data.state);
        if (data.state === "idle") setToolProgress(null);
      } else if (data.type === "tool_progress") {
        setToolProgress({
          toolUseId: data.toolUseId,
          toolName: data.toolName,
          elapsedSeconds: data.elapsedSeconds,
        });
      } else if (data.type === "done") {
        setActivity(null);
        setSessionState(null);
        setToolProgress(null);
        if (data.sessionId) setSessionId(data.sessionId);
      } else if (data.type === "error") {
        setMessages((prev) =>
          updateLastAssistant(prev, (last) =>
            setAssistantError(last, { kind: "generic", message: data.error })
          )
        );
      }
    },
    [setAgentIdBoth]
  );

  /**
   * Attempt to reconnect to an active session via /api/reconnect
   *
   * targetAgentId省略時は現在保持中のagentId（agentIdRef.current）に対して再接続する
   * （送信中の接続断からの復帰）。明示的に指定した場合は、そのAgentへの復帰専用に使う
   * （リロード直後の自動復帰・Agent一覧からの選択復帰）。
   */
  const attemptReconnect = useCallback(
    async (signal: AbortSignal, targetAgentId?: string, expectedRepoId?: string): Promise<boolean> => {
      const agentIdToUse = targetAgentId ?? agentIdRef.current;
      if (!agentIdToUse) return false;
      try {
        const res = await fetch("/api/reconnect", {
          signal,
          headers: { "X-Client-Id": clientId, "X-Agent-Id": agentIdToUse },
        });
        if (!res.ok) return false;

        const reader = res.body?.getReader();
        if (!reader) return false;

        let receivedTerminalEvent = false;
        let sessionCompleted = false;
        // repoId不一致で復帰を中止したかどうか。中止後に届く後続イベントは無視する。
        let repoMismatch = false;

        await processSSEStream(reader, signal, (data) => {
          if (repoMismatch) return;
          if (data.type === "reconnect_state") {
            // P4-5: 復帰先リポジトリの照合。expectedRepoId が指定されているのに一致しない場合は
            // 「他Agentと混線させない」ため静かに諦める（画面には一切反映しない）。
            // ブラウザの戻る/進むで resumeAgentId が残ったまま別リポジトリのURLに遷移した場合等に
            // 「リポジトリBの画面にリポジトリAのAgentの出力が復帰する」事故を防ぐ。
            if (expectedRepoId && data.repoId && data.repoId !== expectedRepoId) {
              repoMismatch = true;
              return;
            }
            // Restore accumulated state from the server snapshot
            setAgentIdBoth(agentIdToUse);
            if (data.sessionId) setSessionId(data.sessionId);
            setPendingPermission(data.pendingPermission ?? null);
            setPendingQuestion(data.pendingQuestion ?? null);
            setIsLoading(!data.completed);
            if (data.assistantMessage) {
              setMessages((prev) => {
                // 自動復帰（画面がまっさら＝messagesが空）の場合は末尾に継ぎ足す先の
                // assistantメッセージが無いため、スナップショットをそのまま追加する。
                // P4-2根本対応: lastUserMessageが取得できた場合は、それを通常のuserメッセージ
                // として先に積んでからassistantメッセージを積む。これにより「何を尋ねたのか」が
                // 画面から消える問題が解消するため、「実行中だった会話を再開しました」の注記は
                // 不要になる（取得できなかった場合のみのフォールバックに格下げする）。
                // 手動再接続（送信中の切断復帰）ではsendMessageが既に空のassistant
                // メッセージを積んでいるので、従来どおりその末尾を更新する（元のユーザー
                // メッセージも画面に既に見えているため、ここでは何も積み直さない）。
                if (prev.length === 0) {
                  const restored = normalizeAssistantMessage(data.assistantMessage);
                  const lastUserMessage: string | null =
                    typeof data.lastUserMessage === "string" && data.lastUserMessage
                      ? data.lastUserMessage
                      : null;
                  const next: Message[] = [];
                  if (lastUserMessage) {
                    next.push({ role: "user", content: lastUserMessage });
                    next.push(restored);
                  } else {
                    // フォールバック: ユーザー発言が取得できなかった場合のみ注記を付ける
                    next.push({
                      ...restored,
                      parts: [
                        { type: "text", content: "（実行中だった会話を再開しました）\n\n" },
                        ...(restored.parts ?? []),
                      ],
                    });
                  }
                  return next;
                }
                return updateLastAssistant(prev, () => normalizeAssistantMessage(data.assistantMessage));
              });
            } else if (typeof data.responseText === "string") {
              setMessages((prev) => {
                if (prev.length === 0) {
                  const lastUserMessage: string | null =
                    typeof data.lastUserMessage === "string" && data.lastUserMessage
                      ? data.lastUserMessage
                      : null;
                  const next: Message[] = [];
                  if (lastUserMessage) next.push({ role: "user", content: lastUserMessage });
                  if (data.responseText) {
                    const note = lastUserMessage ? "" : "（実行中だった会話を再開しました）\n\n";
                    next.push(normalizeAssistantMessage({ role: "assistant", content: note + data.responseText }));
                  } else if (next.length === 0) {
                    return [];
                  }
                  return next;
                }
                return updateLastAssistant(prev, (last) => ({
                  ...normalizeAssistantMessage(last),
                  content: data.responseText,
                  parts: data.responseText
                    ? [{ type: "text", content: data.responseText }]
                    : [],
                }));
              });
            }
            if (data.completed) {
              sessionCompleted = true;
            }
          } else {
            // Normal SSE events after reconnection
            if (data.type === "done" || data.type === "error" || data.type === "limit_error") {
              receivedTerminalEvent = true;
            }
            handleSSEEvent(data);
          }
        });

        if (repoMismatch) return false;
        return sessionCompleted || receivedTerminalEvent;
      } catch {
        return false;
      }
    },
    [processSSEStream, handleSSEEvent, clientId, setAgentIdBoth]
  );

  // P4-5/P4-6: マウント時、実行中Agentへ自動でreconnectし復帰する。
  // リロード後・タブを開き直した後に「続きが画面に出る」ための入口であり、
  // Header のAgent一覧から特定のAgentを選んで復帰する際の入口でもある。
  //
  // 復帰先の決め方は2通り:
  // 1. initialAgentId が明示指定されている場合（Header のAgent一覧から選択され、
  //    そのagentId付きでChatが再マウントされたケース）は、そのAgentへ直接復帰する。
  // 2. 指定が無い場合は、現在のリポジトリに実行中Agentがあるかを自動で探しに行く
  //    （リロード直後・新規チャット画面を開いた直後のケース）。
  //
  // どちらの場合も initialSessionId が指定されているとき（履歴一覧から過去セッションを
  // 開いた場合）は自動復帰の対象外にする。過去セッションを見に来ただけで、そのセッションを
  // 今も実行しているAgentがあるとは限らないため、無関係なAgentに誤って復帰するのを避ける。
  //
  // repoIdが無い（リポジトリ未選択）場合も何もしない。GET /api/agents が404を返すことはなく
  // 空配列で返るため、「実行中Agentが無い」は例外ではなく正常系として静かに扱う。
  useEffect(() => {
    if (initialSessionId || (!repoId && !initialAgentId)) return;
    let cancelled = false;
    // effart本体の先頭でcontrollerを宣言し、クリーンアップから確実にabort()できるようにする
    // （レビュー指摘#3: React 19 StrictMode のマウント→アンマウント→再マウントで
    // 1回目のSSE接続が生き残ったまま2回目が別接続を張るのを防ぐ。
    // 従来は cancelled=true を設定するだけで abort() を呼んでいなかった）。
    const controller = new AbortController();

    (async () => {
      try {
        let targetAgentId: string | null = initialAgentId ?? null;

        if (!targetAgentId) {
          const res = await fetch("/api/agents", {
            signal: controller.signal,
            headers: { "X-Client-Id": clientId },
          });
          if (!res.ok || cancelled) return;
          const data = await res.json();
          const agents: Array<{ agentId: string; repoId: string; completed: boolean; createdAt: number }> =
            Array.isArray(data.agents) ? data.agents : [];
          // 同じリポジトリの実行中(completed=false)Agentのうち、最も新しい(createdAt降順)ものを選ぶ。
          // listAgentsは既に「実行中優先→createdAt降順」でソート済みだが、repoIdで絞った後も
          // 順序が保たれることに依存せず、ここでも明示的に選び直す。
          const candidates = agents.filter((a) => a.repoId === repoId && !a.completed);
          if (candidates.length === 0 || cancelled) return;
          targetAgentId = candidates.reduce((best, cur) => (cur.createdAt > best.createdAt ? cur : best)).agentId;
        }
        if (!targetAgentId || cancelled) return;

        // レビュー指摘#1: このeffectはGET /api/agentsのfetch往復を待つ（上のブロック）ため、
        // その間にユーザーが送信を開始する余地がある。ユーザーの明示的な送信を常に優先するため、
        // abortRef（sendMessage用）が既にセットされている＝送信が先に始まっている場合は、
        // 自動復帰はここで諦める（sendMessage側は止めない）。
        // abortRefをautoReconnectAbortRefと分離したことで、この後に自動復帰を続行しても
        // sendMessageのcontrollerを上書きすることはないが、それでも「無関係な自動復帰の
        // SSEが画面に混入する」こと自体は避けたいため、開始前にここで判定する。
        if (abortRef.current || cancelled) return;
        autoReconnectAbortRef.current = controller;
        setIsReconnecting(true);
        setActivity("実行中のAgentに接続しています...");
        // レビュー指摘#5: repoId（現在表示中のリポジトリ）をexpectedRepoIdとして渡す。
        // ブラウザの戻る/進むでinitialAgentId（resumeAgentId）が残ったまま別リポジトリの
        // URLに遷移した場合等、サーバから返るrepoIdと食い違えば静かに復帰を中止する。
        const reconnected = await attemptReconnect(controller.signal, targetAgentId, repoId);
        if (cancelled) return;
        setIsReconnecting(false);
        setActivity(null);
        if (autoReconnectAbortRef.current === controller) autoReconnectAbortRef.current = null;
        // 404等で復帰できなかった場合は静かに諦める（新規チャット画面のまま）。
        // エラー表示はしない（ユーザーは何も操作していないため、失敗をエラーとして見せる必要はない）。
        void reconnected;
      } catch {
        // ネットワークエラー等も同様に静かに諦める
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      if (autoReconnectAbortRef.current === controller) autoReconnectAbortRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- マウント時に一度だけ試みる（各値はマウント中不変）
  }, []);

  /** Reconnect with retries */
  const reconnectWithRetries = useCallback(
    async (signal: AbortSignal): Promise<boolean> => {
      for (let i = 0; i < MAX_RECONNECT_ATTEMPTS; i++) {
        if (signal.aborted) return false;
        if (i > 0) {
          await new Promise((r) => setTimeout(r, RECONNECT_DELAY_MS));
        }
        if (signal.aborted) return false;
        const ok = await attemptReconnect(signal);
        if (ok) return true;
      }
      return false;
    },
    [attemptReconnect]
  );

  const sendMessage = useCallback(
    async (
      message: string,
      repoId: string,
      images?: ImageAttachment[],
      sessionIdOverride?: string | null,
    ) => {
      // レビュー指摘#1: 自動復帰effect（マウント時、GET /api/agentsのfetch往復を待つ）が
      // 進行中の間にユーザーが送信した場合、ユーザーの明示的な送信を常に優先する。
      // 自動復帰を真っ先にabortしてから自分のcontrollerをセットすることで、
      // 「自動復帰が後からabortRef.currentを上書きし、このsendMessageのfinallyクリーンアップ
      // （isLoading解除等）がスキップされる」「自動復帰のSSEが無関係な出力として画面に混入する」
      // という race condition を防ぐ。
      if (autoReconnectAbortRef.current) {
        autoReconnectAbortRef.current.abort();
        autoReconnectAbortRef.current = null;
      }

      // Abort any existing connection (follow-up during loading)
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }

      const userMsg: Message = { role: "user", content: message };
      if (images?.length) userMsg.images = images;
      setMessages((prev) => [...prev, userMsg]);
      setIsLoading(true);
      setActivity(null);

      // Add empty assistant message that we'll stream into
      setMessages((prev) => [...prev, { role: "assistant", content: "" }]);

      const controller = new AbortController();
      abortRef.current = controller;

      // Prepare API images (strip preview for smaller payload)
      const apiImages = images?.length
        ? images.map(({ data, mediaType }) => ({ data, mediaType }))
        : undefined;
      const requestSessionId = sessionIdOverride !== undefined
        ? sessionIdOverride
        : forceFreshSessionRef.current
          ? null
          : sessionIdRef.current;
      // P4-7: 「現在のAgentを継続」か「新規Agentを起こす」かの判断。
      // agentIdRef.current（無ければ null=新規）をそのまま継続対象として送る。
      // - resetSession後（新規会話）: resetSession内で既に agentIdRef を null化済み。
      // - 履歴一覧から別セッションを開いた直後（initialSessionIdあり）: P4-5の自動復帰effectは
      //   initialSessionId指定時にスキップされる設計のため、agentIdRefはこのマウントの間
      //   一度もセットされず null のまま。よってここで特別扱いしなくても自然に新規Agentになる。
      // なお sendMessage の sessionIdOverride 引数は現状どの呼び出し元からも渡されておらず
      // （Chat.tsxは常にundefinedで呼ぶ）、continueAgentIdの判断材料には使わない。
      const continueAgentId = agentIdRef.current;
      forceFreshSessionRef.current = false;

      // モデル/effort: default も含めて常に明示送信（案2）
      const apiModel = selectedModelRef.current;
      const apiEffort = selectedEffortRef.current ?? undefined;
      // 実行モード（permissionMode）も常に明示送信
      const apiPermissionMode = permissionModeRef.current;

      let receivedDone = false;
      let receivedError = false;
      let lastDataTime = Date.now();
      let keepaliveTimedOut = false;

      // Keepaliveタイムアウト監視: サーバーから45秒以上データが来なければ接続断と判断
      const keepaliveMonitor = setInterval(() => {
        const elapsed = Date.now() - lastDataTime;
        if (elapsed > KEEPALIVE_TIMEOUT_MS) {
          console.log(`[KEEPALIVE] タイムアウト検知: ${Math.round(elapsed / 1000)}秒データなし`);
          keepaliveTimedOut = true;
          controller.abort();
        }
      }, 5_000);

      // iOS Safari: ページが非表示→復帰したときのログ
      const handleVisibilityChange = () => {
        if (document.visibilityState === "visible") {
          const elapsed = Date.now() - lastDataTime;
          console.log(`[VISIBILITY] ページ復帰: 最終データから${Math.round(elapsed / 1000)}秒経過, receivedDone=${receivedDone}, receivedError=${receivedError}`);
        } else {
          console.log("[VISIBILITY] ページ非表示化");
        }
      };
      document.addEventListener("visibilitychange", handleVisibilityChange);

      const doReconnect = async () => {
        console.log("[RECONNECT] 再接続開始");
        const reconnectController = new AbortController();
        abortRef.current = reconnectController;
        setIsReconnecting(true);
        setActivity("再接続中...");
        const reconnected = await reconnectWithRetries(reconnectController.signal);
        setIsReconnecting(false);
        console.log("[RECONNECT]", reconnected ? "成功" : "全リトライ失敗");
        if (!reconnected) {
          setMessages((prev) =>
            updateLastAssistant(prev, (last) =>
              setAssistantError(last, {
                kind: "generic",
                message: "サーバーに接続できません。サーバーが起動しているか確認してください。",
              })
            )
          );
        }
        // まだ自分のcontrollerなら解放 → finallyでisLoadingがクリアされる
        // 新しいsendMessageが別controllerをセット済みなら上書きしない
        if (abortRef.current === reconnectController) {
          abortRef.current = null;
        }
      };

      try {
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Client-Id": clientId },
          body: JSON.stringify({ message, repoId, sessionId: requestSessionId, agentId: continueAgentId, permissionMode: apiPermissionMode, images: apiImages, model: apiModel, effort: apiEffort, chrome: chromeEnabledRef.current || undefined }),
          signal: controller.signal,
        });

        if (!res.ok) {
          let errorMessage = `サーバーエラー (${res.status})`;
          try {
            const body = await res.text();
            if (body) errorMessage += `\n${body}`;
          } catch { /* ignore */ }
          setMessages((prev) =>
            updateLastAssistant(prev, (last) =>
              setAssistantError(last, { kind: "generic", message: errorMessage })
            )
          );
          return;
        }

        const reader = res.body?.getReader();
        if (!reader) return;

        await processSSEStream(
          reader,
          controller.signal,
          (data) => {
            if (data.type === "done") receivedDone = true;
            if (data.type === "error" || data.type === "limit_error") receivedError = true;
            handleSSEEvent(data);
          },
          () => { lastDataTime = Date.now(); }
        );

        // ストリームが正常終了したがdone/errorイベントが来ていない → 接続断の可能性
        if (!receivedDone && !receivedError && (!controller.signal.aborted || keepaliveTimedOut)) {
          console.log("[RECONNECT] ストリーム終了（done/errorなし）→ 再接続を試行");
          await doReconnect();
        }
      } catch (err: unknown) {
        if (err instanceof Error && err.name === "AbortError") {
          if (keepaliveTimedOut) {
            console.log("[RECONNECT] keepaliveタイムアウト → 再接続を試行");
            await doReconnect();
          }
          // else: ユーザーキャンセルまたは新しいsendMessageによる中断 → 再接続しない
        } else {
          console.log("[RECONNECT] 接続エラー → 再接続を試行", err);
          await doReconnect();
        }
      } finally {
        clearInterval(keepaliveMonitor);
        document.removeEventListener("visibilitychange", handleVisibilityChange);
        // Only cleanup if this is still the active controller
        // (a newer sendMessage call may have replaced it)
        if (abortRef.current === controller || abortRef.current === null) {
          console.log("[RECONNECT] クリーンアップ: isLoading解除");
          setIsLoading(false);
          setActivity(null);
          setSessionState(null);
          setToolProgress(null);
          setIsReconnecting(false);
          abortRef.current = null;
        } else {
          console.log("[RECONNECT] クリーンアップスキップ（別のsendMessageがアクティブ）");
        }
      }
    },
    [processSSEStream, handleSSEEvent, reconnectWithRetries, clientId]
  );

  const respondPermission = useCallback(
    async (requestId: string, approved: boolean, forSession = false) => {
      setPendingPermission(null);
      const agentIdToUse = agentIdRef.current;
      if (!agentIdToUse) return; // 継続対象のAgentが無ければ送りようがない（通常発生しない）
      await fetch("/api/permission", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client-Id": clientId, "X-Agent-Id": agentIdToUse },
        body: JSON.stringify({ requestId, approved, scope: forSession ? "session" : undefined }),
      });
    },
    [clientId]
  );

  const respondQuestion = useCallback(
    async (
      requestId: string,
      answers: Record<string, string> | null,
      annotations?: Record<string, { notes?: string }>
    ) => {
      setPendingQuestion(null);
      const agentIdToUse = agentIdRef.current;
      if (!agentIdToUse) return; // 継続対象のAgentが無ければ送りようがない（通常発生しない）
      await fetch("/api/permission", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client-Id": clientId, "X-Agent-Id": agentIdToUse },
        body: JSON.stringify({ requestId, answers: answers ?? {}, annotations }),
      });
    },
    [clientId]
  );

  /** 現在の生成を停止する（UIの脱出口） */
  const stopGeneration = useCallback(async () => {
    if (autoReconnectAbortRef.current) {
      autoReconnectAbortRef.current.abort();
      autoReconnectAbortRef.current = null;
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    // サーバー側のClaude Codeプロセスもinterrupt（対象Agentが無ければ送りようがない）
    const agentIdToUse = agentIdRef.current;
    if (agentIdToUse) {
      try {
        await fetch("/api/interrupt", {
          method: "POST",
          headers: { "X-Client-Id": clientId, "X-Agent-Id": agentIdToUse },
        });
      } catch { /* サーバー到達不能でも無視 */ }
    }
    setIsLoading(false);
    setActivity(null);
    setSessionState(null);
    setToolProgress(null);
    setPendingPermission(null);
    setPendingQuestion(null);
  }, [clientId]);

  const resetSession = useCallback(() => {
    setMessages([]);
    setSessionId(null);
    sessionIdRef.current = null;
    forceFreshSessionRef.current = true;
    setAgentIdBoth(null); // 新規会話に切り替えるため、継続対象のAgentも手放す
    setIsLoading(false);
    setActivity(null);
    setSessionState(null);
    setToolProgress(null);
    setPendingPermission(null);
    setPendingQuestion(null);
    setIsReconnecting(false);
    if (autoReconnectAbortRef.current) {
      autoReconnectAbortRef.current.abort();
      autoReconnectAbortRef.current = null;
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, [setAgentIdBoth]);

  return {
    messages,
    isLoading,
    activity,
    sessionState,
    toolProgress,
    sessionId,
    agentId,
    pendingPermission,
    pendingQuestion,
    isReconnecting,
    sendMessage,
    respondPermission,
    respondQuestion,
    resetSession,
    stopGeneration,
    // モデル / Thinking effort 選択
    models,
    selectedModel,
    selectedEffort,
    setSelectedModel,
    setSelectedEffort,
    // 実行モード（permissionMode）選択
    permissionMode,
    setPermissionMode,
    // Claude in Chrome
    chromeEnabled,
    setChromeEnabled,
  };
}
