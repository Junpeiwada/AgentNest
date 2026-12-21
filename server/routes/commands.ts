import { Router } from "express";
import { stat } from "fs/promises";
import path from "path";
import { BASE_DIR } from "../config.js";
import { getCommands } from "../claude/executor.js";

const router = Router();

/** GET /api/commands/:repoId — リポジトリで使えるスラッシュコマンド・スキルの一覧 */
router.get("/api/commands/:repoId", async (req, res) => {
  const { repoId } = req.params;
  const repoPath = path.join(BASE_DIR, repoId);

  // BASE_DIR 直下のフォルダだけを対象にする（"../" 等で外のフォルダを CLI に開かせない）
  const isDirectChild = !repoId.startsWith(".") && path.dirname(repoPath) === path.resolve(BASE_DIR);
  const isDirectory = isDirectChild && (await stat(repoPath).then((s) => s.isDirectory(), () => false));
  if (!isDirectory) {
    res.status(404).json({ error: "Repository not found" });
    return;
  }

  try {
    res.json({ commands: await getCommands(repoPath) });
  } catch {
    res.status(503).json({ error: "コマンド一覧を取得できませんでした" });
  }
});

export default router;
