import { useEffect, useState } from "react";
import type { SlashCommandInfo } from "../lib/slashCommands";

export type SlashCommandsStatus = "loading" | "ready" | "error";

interface Loaded {
  repoId: string;
  status: "ready" | "error";
  commands: SlashCommandInfo[];
}

const NO_COMMANDS: SlashCommandInfo[] = [];

/**
 * リポジトリのスラッシュコマンド・スキル一覧を取得する。
 * 取得にはサーバー側で CLI の起動が要るため、active（「/」を打った）になって初めて取りに行く。
 * 打ち直すたびに再取得する（サーバー側に5分のキャッシュがある）。再取得中は前回の一覧を出し続ける。
 */
export function useSlashCommands(repoId: string, active: boolean) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  useEffect(() => {
    if (!active || !repoId) return;
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch(`/api/commands/${encodeURIComponent(repoId)}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!Array.isArray(data.commands)) throw new Error("Invalid response");
        setLoaded({ repoId, status: "ready", commands: data.commands });
      } catch {
        if (controller.signal.aborted) return;
        setLoaded((prev) =>
          prev?.repoId === repoId && prev.status === "ready"
            ? prev
            : { repoId, status: "error", commands: NO_COMMANDS }
        );
      }
    })();
    return () => controller.abort();
  }, [repoId, active]);

  const current = loaded?.repoId === repoId ? loaded : null;
  const status: SlashCommandsStatus = current?.status ?? "loading";
  return { commands: current?.commands ?? NO_COMMANDS, status };
}
