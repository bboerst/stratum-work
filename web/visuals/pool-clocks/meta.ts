import { Clock } from "lucide-react";
import { defineVisualMeta } from "../framework/types";

export default defineVisualMeta({
  id: "pool-clocks",
  title: "Pool clocks",
  description: "The time some pools write into their coinbase, compared with the block header's ntime or our receive time.",
  icon: Clock,
  status: "lab",
  category: "pools",
});
