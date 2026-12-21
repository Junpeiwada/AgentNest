// 入力欄の「/」候補表示のロジック

export interface SlashCommandInfo {
  name: string;
  description: string;
  argumentHint: string;
  aliases: string[];
}

/** 入力がコマンド名の途中なら「/」より後ろを返す。引数に入った後や通常の文では null。 */
export function slashQuery(text: string): string | null {
  const match = text.match(/^\/(\S*)$/);
  return match ? match[1] : null;
}

/**
 * 候補を絞り込む。大文字小文字は区別しない。
 * 名前の前方一致 → 名前・別名の部分一致 → 説明文の一致、の順に並べる（同順位は元の並びのまま）。
 */
export function filterCommands(commands: SlashCommandInfo[], query: string): SlashCommandInfo[] {
  const q = query.toLowerCase();
  if (!q) return commands;
  const rank = (c: SlashCommandInfo): number => {
    const names = [c.name, ...c.aliases].map((n) => n.toLowerCase());
    if (names[0].startsWith(q)) return 0;
    if (names.some((n) => n.includes(q))) return 1;
    return c.description.toLowerCase().includes(q) ? 2 : 3;
  };
  return commands
    .map((command) => ({ command, rank: rank(command) }))
    .filter((x) => x.rank < 3)
    .sort((a, b) => a.rank - b.rank)
    .map((x) => x.command);
}

/**
 * 「/Enako-Update」のように大文字小文字だけが違うコマンド名を、正式な名前に直す。
 * 一致するものが無い・複数ある場合はそのまま返す。
 */
export function canonicalizeCommand(message: string, commands: SlashCommandInfo[]): string {
  const match = message.match(/^\/(\S+)/);
  if (!match) return message;
  const typed = match[1];
  if (commands.some((c) => c.name === typed || c.aliases.includes(typed))) return message;
  const hits = commands.filter((c) => c.name.toLowerCase() === typed.toLowerCase());
  return hits.length === 1 ? `/${hits[0].name}${message.slice(match[0].length)}` : message;
}
