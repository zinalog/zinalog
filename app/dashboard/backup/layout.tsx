import { ReactNode } from "react";
import { requireUser } from "@/lib/session-auth";

export default async function BackupLayout({
  children,
}: {
  children: ReactNode;
}) {
  await requireUser("admin");
  return children;
}
