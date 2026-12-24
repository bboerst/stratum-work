import { EyeOff } from "lucide-react";
import { defineVisualMeta } from "../framework/types";

export default defineVisualMeta({
  id: "off-mempool",
  title: "Unseen transactions",
  description: "Share of each block's transactions never in our node's mempool (combined total: includes below-default-relay-policy transactions, not yet split).",
  icon: EyeOff,
  status: "lab",
  category: "pools",
});
