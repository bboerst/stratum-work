import { CalendarRange } from "lucide-react";
import { defineVisualMeta } from "../framework/types";

export default defineVisualMeta({
  id: "coverage",
  title: "Collection coverage",
  description: "Which heights did each feed's collectors cover, and where are the gaps?",
  icon: CalendarRange,
  status: "lab",
  category: "pools",
});
