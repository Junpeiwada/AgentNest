import { useRef, useCallback, useEffect } from "react";
import { Box } from "@mui/material";
import MessageList from "./MessageList";
import MessageInput from "./MessageInput";
import ActivityIndicator from "./ActivityIndicator";
import PermissionDialog from "./PermissionDialog";
import QuestionDialog from "./QuestionDialog";
import { useChat } from "../hooks/useChat";
import { useWakeLock } from "../hooks/useWakeLock";
import type { Message, ImageAttachment } from "../hooks/useChat";

interface Props {
  repoId: string;
  onSessionIdChange?: (sessionId: string | null) => void;
  initialMessages?: Message[];
  initialSessionId?: string | null;
  initialAgentId?: string | null;
  visible?: boolean;
}

export default function Chat({ repoId, onSessionIdChange, initialMessages, initialSessionId, initialAgentId, visible }: Props) {
  const {
    messages,
    isLoading,
    activity,
    sessionState,
    toolProgress,
    sessionId,
    pendingPermission,
    pendingQuestion,
    sendMessage,
    respondPermission,
    respondQuestion,
    stopGeneration,
    models,
    selectedModel,
    selectedEffort,
    setSelectedModel,
    setSelectedEffort,
    permissionMode,
    setPermissionMode,
    chromeEnabled,
    setChromeEnabled,
  } = useChat(initialMessages, initialSessionId, repoId, initialAgentId);

  // AI応答待ち中はiPhoneのスリープを防止
  useWakeLock(isLoading);

  // sessionId変更時に親に通知
  const prevSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      onSessionIdChange?.(sessionId);
    }
  }, [sessionId, onSessionIdChange]);

  const handleStop = useCallback(async () => {
    await stopGeneration();
  }, [stopGeneration]);

  const handleSend = useCallback(
    (msg: string, images?: ImageAttachment[]) => sendMessage(msg, repoId, images),
    [sendMessage, repoId]
  );

  return (
    <Box
      sx={{
        display: "flex",
        flexDirection: "column",
        flex: 1,
        minHeight: 0,
        position: "relative",
      }}
    >
      <MessageList messages={messages} isLoading={isLoading} repoId={repoId} />

      {/* Bottom section: activity + input */}
      <Box
        sx={{
          flexShrink: 0,
          width: "100%",
          maxWidth: "var(--max-width)",
          mx: "auto",
          px: { xs: 1, sm: 2 },
          pb: {
            xs: "calc(12px + env(safe-area-inset-bottom) * (1 - var(--keyboard-visible, 0)))",
            sm: "calc(16px + env(safe-area-inset-bottom) * (1 - var(--keyboard-visible, 0)))"
          },
          transition: "padding-bottom 0.2s ease",
        }}
      >
        <ActivityIndicator activity={activity} isLoading={isLoading} sessionState={sessionState} toolProgress={toolProgress} />
        <MessageInput
          repoId={repoId}
          onSend={handleSend}
          onStop={handleStop}
          disabled={!repoId || !!pendingPermission || !!pendingQuestion}
          isLoading={isLoading}
          visible={visible}
          models={models}
          selectedModel={selectedModel}
          selectedEffort={selectedEffort}
          onSelectModel={setSelectedModel}
          onSelectEffort={setSelectedEffort}
          permissionMode={permissionMode}
          onSelectMode={setPermissionMode}
          chromeEnabled={chromeEnabled}
          onChangeChrome={setChromeEnabled}
        />
      </Box>

      {pendingPermission && (
        <PermissionDialog
          permission={pendingPermission}
          onRespond={respondPermission}
        />
      )}

      {pendingQuestion && (
        <QuestionDialog
          question={pendingQuestion}
          onRespond={respondQuestion}
        />
      )}
    </Box>
  );
}
