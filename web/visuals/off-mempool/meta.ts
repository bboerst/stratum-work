import { EyeOff } from "lucide-react";
import { defineVisualMeta } from "../framework/types";

export default defineVisualMeta({
  id: "off-mempool",
  title: "Unseen transactions",
  description: "Share of each block's transactions our Bitcoin node never had in its mempool before the block connected.",
  icon: EyeOff,
  status: "lab",
  category: "pools",
});
