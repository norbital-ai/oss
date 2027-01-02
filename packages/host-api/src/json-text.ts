import { Schema } from 'effect';

/** The JSON a text holds, or none for text that is no JSON. */
export const json_of_text = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
