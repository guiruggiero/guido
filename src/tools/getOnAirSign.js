// Imports
import {Type} from "@google/genai";
import {getOnAirSign} from "../utils/guiddleware.js";

// Tool definition
export const definition = {
    name: "getOnAirSign",
    description: "Gets the color the On Air sign is currently showing (off, yellow, or red), and whether it is online",
    parameters: {
        type: Type.OBJECT,
        properties: {},
    },
};

// Tool handler
export const handler = async () => {
    const sign = await getOnAirSign();
    return {
        success: true,
        state: sign.state,
        online: sign.online,
        ageSeconds: sign.ageSeconds,
    };
};