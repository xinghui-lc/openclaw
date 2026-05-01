import {
  buildBuiltInModelSuppressionPredicate as buildBuiltInModelSuppressionPredicateImpl,
  type BuiltInModelSuppressionPredicate,
} from "../plugins/manifest-model-suppression.js";
import { shouldSuppressBuiltInModel as shouldSuppressBuiltInModelImpl } from "./model-suppression.js";

type ShouldSuppressBuiltInModel =
  typeof import("./model-suppression.js").shouldSuppressBuiltInModel;

export function shouldSuppressBuiltInModel(
  ...args: Parameters<ShouldSuppressBuiltInModel>
): ReturnType<ShouldSuppressBuiltInModel> {
  return shouldSuppressBuiltInModelImpl(...args);
}

export type { BuiltInModelSuppressionPredicate };

export function buildBuiltInModelSuppressionPredicate(
  ...args: Parameters<typeof buildBuiltInModelSuppressionPredicateImpl>
): ReturnType<typeof buildBuiltInModelSuppressionPredicateImpl> {
  return buildBuiltInModelSuppressionPredicateImpl(...args);
}
