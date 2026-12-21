import { z } from "zod";

const freeform = z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]);

const noulQuestionSchema = z.looseObject({
  type: z.literal("noul"),
  instructions: freeform.nullish(),
  criteria: z.looseObject({ true: freeform.nullish(), false: freeform.nullish() }).nullish(),
});

const choiceQuestionSchema = z.looseObject({
  type: z.literal("choice"),
  instructions: freeform.nullish(),
  criteria: z
    .record(z.string(), freeform.nullable())
    .refine((criteria) => Object.keys(criteria).length > 0, "choice criteria need at least one option"),
});

const scoreQuestionSchema = z.looseObject({
  type: z.literal("score"),
  instructions: freeform.nullish(),
  criteria: z.array(freeform.nullable()).min(1),
});

const boxQuestionSchema = z.looseObject({
  type: z.literal("box"),
  instructions: freeform.nullish(),
});

const imageAsset = z
  .looseObject({
    type: z.literal("image").optional(),
    format: z.enum(["png", "jpg", "jpeg"]).optional(),
    data_base64: z.string().min(1).optional(),
    part: z.string().min(1).optional(),
  })
  .refine((asset) => asset.part || (asset.format && asset.data_base64), "expected an image part or format and data_base64");

export const systemOneQuestionSchema = z.discriminatedUnion(
  "type",
  [noulQuestionSchema, choiceQuestionSchema, scoreQuestionSchema, boxQuestionSchema],
  {
    error: (issue) => (issue.code === "invalid_union" ? "question type must be noul, choice, score, or box" : undefined),
  },
);

export const systemOneRequestSchema = z.looseObject({
  model: z.string().min(1),
  state: freeform,
  stream: z.literal(false).optional(),
  assets: z
    .record(z.string().min(1), imageAsset)
    .refine((assets) => Object.keys(assets).length > 0, "assets need at least one entry")
    .optional(),
  questions: z
    .record(z.string(), systemOneQuestionSchema)
    .refine((questions) => Object.keys(questions).length > 0, "questions need at least one entry"),
});

export type SystemOneRequest = z.infer<typeof systemOneRequestSchema>;

const probability = z.number().min(0).max(1);
const distribution = {
  confidence: probability.nullish(),
  probabilities: z.record(z.string(), probability).optional(),
};
const answer = z.discriminatedUnion("type", [
  z.looseObject({ type: z.literal("noul"), noul: probability }),
  z.looseObject({ type: z.literal("choice"), choice: z.string(), ...distribution }),
  z.looseObject({ type: z.literal("score"), score: z.number(), ...distribution }),
  z.looseObject({
    type: z.literal("box"),
    box: z.looseObject({ top: probability, bottom: probability, left: probability, right: probability }),
    confidence: probability.nullish(),
  }),
  z.looseObject({ type: z.literal("refusal") }),
]);

export const systemOneResponseSchema = z.looseObject({
  answers: z.record(z.string(), answer),
});
