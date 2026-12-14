// Imports
import {Type} from "@google/genai";
import {setOnAirSign} from "../utils/guiddleware.js";

// Tool definition
export const definition = {
    name: "setOnAirSign",
    description: "Sets the On Air sign: red (do not disturb), yellow (heads up), or off",
    parameters: {
        type: Type.OBJECT,
        properties: {
            state: {
                type: Type.STRING,
                enum: ["off", "yellow", "red"],
                description: "Sign color; \"off\" turns it off",
            },
            minutes: {
                type: Type.INTEGER,
                description: "Optional, 1-480: minutes to hold the color before turning off. Ignored for \"off\"",
            },
        },
        required: ["state"],
    },
};

// Tool handler
export const handler = async (args) => {
    const payload = {state: args.state};
    if (args.state !== "off" && args.minutes !== undefined) payload.minutes = args.minutes;

    await setOnAirSign(payload);

    return {
        success: true,
        state: args.state,
        minutes: payload.minutes,
    };
};