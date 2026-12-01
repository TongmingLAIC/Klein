import { useMutation } from "@tanstack/react-query";
import { createSpace } from "@/features/space/services/space-service";

export function useCreateSpaceMutation() {
  return useMutation({
    mutationFn: (data: unknown) => createSpace(data),
  });
}
