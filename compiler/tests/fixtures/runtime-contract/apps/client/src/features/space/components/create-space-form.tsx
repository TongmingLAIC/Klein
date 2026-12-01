import React, { useEffect } from "react";
import { TextInput, Textarea } from "@mantine/core";
import { useForm } from "@mantine/form";
import { zod4Resolver } from "mantine-form-zod-resolver";
import { z } from "zod/v4";
import { useCreateSpaceMutation } from "@/features/space/queries/space-query.ts";
import { computeSpaceSlug } from "@/lib";

const formSchema = z.object({
  name: z.string().trim().min(2).max(100),
  slug: z
    .string()
    .trim()
    .min(2)
    .max(100)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, "invalid slug"),
  description: z.string().max(500),
});

export function CreateSpaceForm() {
  const createSpaceMutation = useCreateSpaceMutation();
  const form = useForm({
    validate: zod4Resolver(formSchema),
    initialValues: { name: "", slug: "", description: "" },
  });

  useEffect(() => {
    const slug = computeSpaceSlug(form.values.name);
    form.setFieldValue("slug", slug);
  }, [form.values.name]);

  const handleSubmit = async (data: {
    name?: string;
    slug?: string;
    description?: string;
  }) => {
    const spaceData = {
      name: data.name,
      slug: data.slug,
      description: data.description,
    };
    await createSpaceMutation.mutateAsync(spaceData);
  };

  return (
    <form onSubmit={form.onSubmit((values) => handleSubmit(values))}>
      <TextInput id="name" withAsterisk label="Space name" {...form.getInputProps("name")} />
      <TextInput id="slug" withAsterisk label="Space slug" {...form.getInputProps("slug")} />
      <Textarea id="description" label="Space description" {...form.getInputProps("description")} />
    </form>
  );
}
