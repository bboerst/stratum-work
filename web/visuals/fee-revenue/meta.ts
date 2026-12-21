import { Coins } from "lucide-react";
import { defineVisualMeta } from "../framework/types";

export default defineVisualMeta({
  id: "fee-revenue",
  title: "Fee revenue",
  description: "When each block was found, how much each template provider's work would have paid compared with the median provider's.",
  icon: Coins,
  status: "lab",
  category: "pools",
});
