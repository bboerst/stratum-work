import { ListOrdered } from "lucide-react";
import { defineVisualMeta } from "../framework/types";

export default defineVisualMeta({
  id: "template-top",
  title: "Template top (positions 1–15)",
  description: "What fee rates sit at positions 1–15 of each feed's templates compared with our node's mempool.",
  icon: ListOrdered,
  status: "lab",
  category: "pools",
});
