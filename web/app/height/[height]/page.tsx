import { notFound } from "next/navigation";
import BlockPage from "@/components/redesign/BlockPage";

export default async function HeightPage({ params }: { params: Promise<{ height: string }> }) {
  const { height } = await params;
  if (!/^[1-9][0-9]{0,8}$/.test(height)) notFound();
  const blockHeight = Number(height);
  return <BlockPage key={blockHeight} height={blockHeight} />;
}