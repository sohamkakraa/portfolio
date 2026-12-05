import type { Metadata } from "next";
import "./dj.css";

export const metadata: Metadata = {
  title: "AI DJ",
  description: "A DJ that plans, mixes and takes requests.",
  robots: { index: false, follow: false },
};

export default function DjLayout({ children }: { children: React.ReactNode }) {
  return <div className="dj-root">{children}</div>;
}
