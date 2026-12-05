import Guest from "@/components/dj/Guest";

export default async function JoinPage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  return <Guest code={code.toUpperCase().slice(0, 5)} />;
}
