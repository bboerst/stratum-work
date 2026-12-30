import { GitCompareArrows } from "lucide-react";
import { defineVisualMeta } from "../framework/types";

export default defineVisualMeta({
  id: "delivery-spread",
  title: "Delivery spread",
  description: "How far apart a pool's direct collector connections receive its first new-block work, and whether one connection consistently arrives first.",
  icon: GitCompareArrows,
  status: "lab",
  category: "pools",
});
