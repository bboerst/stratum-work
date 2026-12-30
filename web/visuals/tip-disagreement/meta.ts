import { GitFork } from "lucide-react";
import { defineVisualMeta } from "../framework/types";

export default defineVisualMeta({
  id: "tip-disagreement",
  title: "Tip disagreement",
  description: "Blocks where one of a pool's connections sent fresh old-tip work after another connection had already moved to the new tip.",
  icon: GitFork,
  status: "lab",
  category: "pools",
});
