/** Context shared by the selected command after project selection and authority checks. */
export type CommandContext = ReturnType<typeof import("./main.ts").createCommandContext>;
