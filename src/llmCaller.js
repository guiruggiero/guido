// Imports
import {GoogleGenAI, FunctionCallingConfigMode} from "@google/genai";
import {startActiveObservation, startObservation, propagateAttributes} from "@langfuse/tracing";
import {getGuiDoPrompt} from "./promptFetcher.js";
import * as Sentry from "@sentry/node";
import {reportError} from "./utils/reportError.js";
import {
    definition as addToCalendarDef,
    handler as addToCalendarHandler,
} from "./tools/addToCalendar.js";
import {
    definition as summarizeDef,
    handler as summarizeHandler,
} from "./tools/summarize.js";
import {
    definition as addToSettleUpDef,
    handler as addToSettleUpHandler,
} from "./tools/addToSettleUp.js";
import {
    definition as addReminderDef,
    handler as addReminderHandler,
} from "./tools/addReminder.js";
import {
    definition as completeTaskDef,
    handler as completeTaskHandler,
} from "./tools/completeTask.js";
import {
    definition as askClaudeCodeDef,
    handler as askClaudeCodeHandler,
} from "./tools/askClaudeCode.js";
import {
    definition as trackFlightDef,
    handler as trackFlightHandler,
} from "./tools/trackFlight.js";
import {
    definition as getLockStatusDef,
    handler as getLockStatusHandler,
} from "./tools/getLockStatus.js";
import {
    definition as lockDoorDef,
    handler as lockDoorHandler,
} from "./tools/lockDoor.js";
import {
    definition as unlockDoorDef,
    handler as unlockDoorHandler,
} from "./tools/unlockDoor.js";
import {
    definition as addToTrelloDef,
    handler as addToTrelloHandler,
} from "./tools/addToTrello.js";
import {
    definition as searchTrelloCardsDef,
    handler as searchTrelloCardsHandler,
} from "./tools/searchTrelloCards.js";
import {
    definition as editTrelloCardDef,
    handler as editTrelloCardHandler,
} from "./tools/editTrelloCard.js";
import {
    definition as getOnAirSignDef,
    handler as getOnAirSignHandler,
} from "./tools/getOnAirSign.js";
import {
    definition as setOnAirSignDef,
    handler as setOnAirSignHandler,
} from "./tools/setOnAirSign.js";

// Initialize Gemini client
const ai = new GoogleGenAI({apiKey: process.env.GEMINI_API_KEY});

// Tool registry
const functionDeclarations = [
    addToCalendarDef,
    summarizeDef,
    addToSettleUpDef,
    addReminderDef,
    completeTaskDef,
    askClaudeCodeDef,
    trackFlightDef,
    getLockStatusDef,
    lockDoorDef,
    unlockDoorDef,
    addToTrelloDef,
    searchTrelloCardsDef,
    editTrelloCardDef,
    getOnAirSignDef,
    setOnAirSignDef,
];
const toolHandlers = {
    [addToCalendarDef.name]: addToCalendarHandler,
    [summarizeDef.name]: summarizeHandler,
    [addToSettleUpDef.name]: addToSettleUpHandler,
    [addReminderDef.name]: addReminderHandler,
    [completeTaskDef.name]: completeTaskHandler,
    [askClaudeCodeDef.name]: askClaudeCodeHandler,
    [trackFlightDef.name]: trackFlightHandler,
    [getLockStatusDef.name]: getLockStatusHandler,
    [lockDoorDef.name]: lockDoorHandler,
    [unlockDoorDef.name]: unlockDoorHandler,
    [addToTrelloDef.name]: addToTrelloHandler,
    [searchTrelloCardsDef.name]: searchTrelloCardsHandler,
    [editTrelloCardDef.name]: editTrelloCardHandler,
    [getOnAirSignDef.name]: getOnAirSignHandler,
    [setOnAirSignDef.name]: setOnAirSignHandler,
};

// Model configuration
const modelConfig = {
    model: "gemini-3.8-flash",
    config: {
        thinkingConfig: {
            thinkingLevel: "low", // "low, "minimal", "medium"
        },
        tools: [
            {functionDeclarations},
            {googleSearch: {}},
            {urlContext: {}},
        ],
        toolConfig: {
            functionCallingConfig: {
                mode: FunctionCallingConfigMode.AUTO,
            },
            includeServerSideToolInvocations: true, // Required to combine built-in tools (googleSearch, urlContext) with function calling
        },
    },
};

// Executes one round of tool calls concurrently
async function executeToolCalls(toolCalls) {
    const toolResults = await Promise.all(toolCalls.map(async (toolCall) => {
        // Create tool observation
        const toolObs = startObservation(`tool-${toolCall.name}`,
            {input: toolCall.args},
            {asType: "tool"},
        );

        // Execute the tool
        const handler = toolHandlers[toolCall.name];
        if (!handler) throw new Error(`Unknown tool: ${toolCall.name}`);

        let toolResult;
        try {
            toolResult = await handler(toolCall.args);
        } catch (error) {
            reportError("handleTool", error, {
                context: {toolName: toolCall.name, toolCall: toolCall.args},
            });
            toolResult = `Error calling tool ${toolCall.name}: ${error.message}`;
        }

        // Update tool observation
        toolObs.update({output: toolResult});
        toolObs.end();

        return {toolCall, toolResult};
    }));

    let taskStatus;
    // toolResults preserves toolCalls order
    const toolResponse = toolResults.map(({toolCall, toolResult}) => {
        if (toolResult.taskStatus) taskStatus = toolResult.taskStatus;
        return {
            functionResponse: {
                name: toolCall.name,
                response: toolResult,
            },
        };
    });

    return {toolResponse, taskStatus};
}

// Runs the tool-call loop until it stops calling tools or iteration cap
async function runToolLoop(chat, initialResponse) {
    const MAX_TOOL_ITERATIONS = 10;
    let currentResponse = initialResponse;
    let taskStatus;
    let iterations = 0;

    while (currentResponse?.functionCalls && currentResponse.functionCalls.length > 0) {
        if (++iterations > MAX_TOOL_ITERATIONS) {
            Sentry.logger.warn("Tool loop iteration limit reached", {iterations});
            break;
        }

        // Run multiple calls concurrently, not sequentially
        const {toolResponse, taskStatus: newStatus} =
            await executeToolCalls(currentResponse.functionCalls);
        if (newStatus) taskStatus = newStatus;

        // Create observation for processing tool results
        const toolFollowUpObs = startObservation("llm-call-followup",
            {
                model: modelConfig.model,
                input: toolResponse,
            },
            {asType: "generation"},
        );

        // Send tool results to model
        try {
            currentResponse = await chat.sendMessage({message: toolResponse});

            // Update tool result processing observation
            toolFollowUpObs.update({
                output: currentResponse.candidates?.[0]?.content?.parts?.[0]?.text,
                usageDetails: currentResponse.usageMetadata ? {
                    input: currentResponse.usageMetadata.promptTokenCount,
                    output: currentResponse.usageMetadata.candidatesTokenCount,
                    total: currentResponse.usageMetadata.totalTokenCount,
                } : undefined,
            });
            toolFollowUpObs.end();

        } catch (error) {
            toolFollowUpObs.update({level: "ERROR", statusMessage: error.message});
            toolFollowUpObs.end();
            throw error;
        }
    }

    return {finalResponse: currentResponse, taskStatus};
}

// Call LLM
export async function callLLM(message) {
    return await propagateAttributes(
        {sessionId: String(message.taskID), traceName: "llm-interaction"},
        () => callLLMTraced(message),
    );
}

async function callLLMTraced(message) {
    return await startActiveObservation("llm-interaction", async (trace) => {
        // Update trace with metadata
        trace.update({
            input: {
                messageid: message.id,
                messageType: message.type,
            },
            metadata: {
                taskId: message.taskID,
                timestamp: message.timestamp.toISOString(),
            },
        });

        try {
            // Get model prompt
            const instructions = await getGuiDoPrompt({ // Prompt variable
                today: (message.timestamp).toLocaleDateString("en-US", {day: "numeric", month: "long", year: "numeric", timeZone: "America/Los_Angeles"}),
                time: (message.timestamp).toLocaleTimeString("en-US", {hour: "2-digit", minute: "2-digit", timeZone: "America/Los_Angeles"}),
            });

            // Initialize chat with task history and prompt
            const chat = ai.chats.create({
                ...modelConfig,
                config: {
                    ...modelConfig.config,
                    systemInstruction: instructions,
                },
                history: message.taskHistory,
            });

            // Construct message for LLM
            let llmMessage = null;
            if (message.type === "text") llmMessage = message.content;

            // Media message
            else {
                llmMessage = [
                    {inlineData: {
                        mimeType: `${message.type}/${message.extension}`,
                        data: message.content, // Base64 data
                    }},
                ];
            }

            // Create generation observation for LLM call
            const generationObs = startObservation("llm-call",
                {
                    model: modelConfig.model,
                    modelParameters: {thinkingLevel: modelConfig.config.thinkingConfig.thinkingLevel},
                    input: typeof llmMessage === "string" ? llmMessage : "[Media content]",
                },
                {asType: "generation"},
            );

            // Call LLM
            let response;
            try {
                response = await chat.sendMessage({message: llmMessage});

                // Update generation observation
                generationObs.update({
                    output: response.candidates?.[0]?.content?.parts?.[0]?.text,
                    usageDetails: response.usageMetadata ? {
                        input: response.usageMetadata.promptTokenCount,
                        output: response.usageMetadata.candidatesTokenCount,
                        total: response.usageMetadata.totalTokenCount,
                    } : undefined,
                });
                generationObs.end();

            } catch (error) {
                generationObs.update({level: "ERROR", statusMessage: error.message});
                generationObs.end();
                throw error;
            }

            // No tool calls
            if (!response?.functionCalls || response.functionCalls.length === 0) {
                trace.update({output: response.candidates?.[0]?.content?.parts?.[0]?.text});
                return {response: response.candidates?.[0]?.content?.parts?.[0]?.text ?? ""};
            }

            // Handle tool calls
            const {finalResponse: currentResponse, taskStatus} =
                await runToolLoop(chat, response);

            // Update trace with final output
            trace.update({
                output: currentResponse.candidates?.[0]?.content?.parts?.[0]?.text,
                metadata: {toolsUsed: !!taskStatus},
            });

            // No more tool calls
            return {
                response: currentResponse.candidates?.[0]?.content?.parts?.[0]?.text ?? "",
                taskStatus: taskStatus,
            };

        } catch (error) {
            // Preserve a more specific userMessage set upstream instead of overwriting it
            reportError("callLLM", error, {
                context: {
                    taskHistory: message.taskHistory,
                    messageType: message.type,
                    messageID: message.id,
                },
                userMessage: error.userMessage ?? "❌ LLM call error",
            });

            // Update trace with error
            trace.update({
                level: "ERROR",
                statusMessage: error.message,
            });

            throw error;
        }
    });
}