import { useEffect, useRef } from "react";
import { Box, Typography } from "@mui/material";
import type { SlashCommandInfo } from "../lib/slashCommands";
import type { SlashCommandsStatus } from "../hooks/useSlashCommands";

interface Props {
  commands: SlashCommandInfo[];
  status: SlashCommandsStatus;
  activeIndex: number;
  onSelect: (name: string) => void;
}

/** 入力欄のすぐ上に重ねて出す、スラッシュコマンド / スキルの候補一覧 */
export default function SlashCommandMenu({ commands, status, activeIndex, onSelect }: Props) {
  const activeRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, commands]);

  return (
    <Box
      role="listbox"
      aria-label="コマンドの候補"
      // 候補を押しても入力欄のフォーカス（iPhone ではキーボード）を失わないようにする
      onMouseDown={(e) => e.preventDefault()}
      sx={(theme) => ({
        position: "absolute",
        left: 0,
        right: 0,
        bottom: "calc(100% + 6px)",
        zIndex: 10,
        maxHeight: "min(40vh, 320px)",
        overflowY: "auto",
        p: 0.5,
        bgcolor: "background.paper",
        border: `1px solid ${theme.palette.border}`,
        borderRadius: "var(--radius-lg)",
        boxShadow: "var(--shadow-lg)",
      })}
    >
      {commands.length === 0 && (
        <Typography sx={(theme) => ({ px: 1.25, py: 1, fontSize: "13px", color: theme.palette.text.secondary })}>
          {status === "loading" ? "コマンドを読み込み中..." : "コマンド一覧を取得できませんでした"}
        </Typography>
      )}
      {commands.map((c, i) => {
        const active = i === activeIndex;
        return (
          <Box
            key={c.name}
            ref={active ? activeRef : undefined}
            role="option"
            aria-selected={active}
            onClick={() => onSelect(c.name)}
            sx={(theme) => ({
              minHeight: 44,
              px: 1.25,
              py: 0.75,
              borderRadius: "var(--radius-sm)",
              cursor: "pointer",
              bgcolor: active ? theme.palette.accent.soft : "transparent",
              "&:hover": { bgcolor: active ? theme.palette.accent.soft : theme.palette.bgSecondary },
            })}
          >
            <Typography sx={{ fontSize: "13.5px", fontWeight: 600, wordBreak: "break-all" }}>
              /{c.name}
              {c.argumentHint && (
                <Box component="span" sx={(theme) => ({ ml: 1, fontWeight: 400, color: theme.palette.textTertiary })}>
                  {c.argumentHint}
                </Box>
              )}
            </Typography>
            {c.description && (
              <Typography
                sx={(theme) => ({
                  fontSize: "12px",
                  color: theme.palette.text.secondary,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                })}
              >
                {c.description}
              </Typography>
            )}
          </Box>
        );
      })}
    </Box>
  );
}
