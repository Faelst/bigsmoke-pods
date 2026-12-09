import { withAdmin } from "@/lib/admin-auth";
import { adminStats } from "@/lib/orders";

// ?period=hoje|semana|mes ou ?from=YYYY-MM-DD&to=YYYY-MM-DD (horário de Brasília); sem parâmetros, mês atual.
export const GET = withAdmin(async (req: Request) => {
  const q = new URL(req.url).searchParams;
  return Response.json(await adminStats({ period: q.get("period"), from: q.get("from"), to: q.get("to") }));
});
