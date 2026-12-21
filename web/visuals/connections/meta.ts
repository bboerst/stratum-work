import { Network } from "lucide-react";
import { defineVisualMeta } from "../framework/types";

export default defineVisualMeta({
  id: "connections",
  title: "Connections",
  description: "Each pool's connection to our collectors: who hosts it, its TCP signature, round-trip times and how connections ended.",
  icon: Network,
  status: "lab",
  category: "pools",
});
