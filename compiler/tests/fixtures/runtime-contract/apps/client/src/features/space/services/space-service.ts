import { api } from "@/lib/api";

export async function getSpaceById(spaceId: string) {
  const req = await api.post("/spaces/info", { spaceId });
  return req.data;
}

export async function createSpace(data: unknown) {
  const req = await api.post("/spaces/create", data);
  return req.data;
}
