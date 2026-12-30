import { Tag } from "lucide-react";
import { defineVisualMeta } from "../framework/types";

export default defineVisualMeta({
  id: "coinbase-identity",
  title: "Coinbase identity",
  description: "Which pool identity does each feed's coinbase tag claim over time, and when do feeds switch?",
  icon: Tag,
  status: "lab",
  category: "pools",
});
