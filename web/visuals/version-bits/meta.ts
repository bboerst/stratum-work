import { Binary } from "lucide-react";
import { defineVisualMeta } from "../framework/types";

export default defineVisualMeta({
  id: "version-bits",
  title: "Version-bit classes",
  description: "Block share of each pool in three exact BIP320 rolled version-bit classes per 2,016-block epoch — patterns only, not hardware.",
  icon: Binary,
  status: "lab",
  category: "pools",
});
