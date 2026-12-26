import { SlidersHorizontal } from "lucide-react";
import { defineVisualMeta } from "../framework/types";

export default defineVisualMeta({
  id: "threshold",
  title: "Where would you draw the line?",
  description: "How sensitive is the >50% operator count to the 80% identical-work threshold?",
  icon: SlidersHorizontal,
  status: "lab",
  category: "pools",
});
