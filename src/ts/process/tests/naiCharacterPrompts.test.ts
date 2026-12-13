import { describe, expect, it } from "vitest";

import {
    buildNAICharacterPrompts,
    naiCharactersToIllustrationPrompt,
    normalizeNAICharacterList,
    type NAIImageGenOptions,
} from "../naiCharacterPrompts";

// Modules hand these options over as a Lua table, which the bridge turns into a plain
// object with no type checks. Anything unexpected has to degrade to a documented
// default rather than corrupt the request.
const fromLua = (json: string) => JSON.parse(json) as NAIImageGenOptions;

describe("buildNAICharacterPrompts", () => {
    it("leaves the request untouched when no options are supplied", () => {
        expect(buildNAICharacterPrompts()).toEqual({
            useCoords: false,
            posCharCaptions: [],
            negCharCaptions: [],
            characterPrompts: undefined,
        });
    });

    it("builds char_captions and characterPrompts for multiple characters", () => {
        const built = buildNAICharacterPrompts(
            fromLua('{"characters":[{"prompt":"1girl","negative":"blurry"},{"prompt":"1boy"}]}')
        );

        expect(built.posCharCaptions).toEqual([
            { char_caption: "1girl", centers: [{ x: 0, y: 0 }] },
            { char_caption: "1boy", centers: [{ x: 0, y: 0 }] },
        ]);
        expect(built.negCharCaptions).toEqual([
            { char_caption: "blurry", centers: [{ x: 0, y: 0 }] },
            { char_caption: "", centers: [{ x: 0, y: 0 }] },
        ]);
        expect(built.characterPrompts).toEqual([
            { prompt: "1girl", uc: "blurry", center: { x: 0, y: 0 }, enabled: true },
            { prompt: "1boy", uc: "", center: { x: 0, y: 0 }, enabled: true },
        ]);
    });

    it("converts SD-style emphasis in character prompts, preserving escaped parens", () => {
        const built = buildNAICharacterPrompts(
            fromLua('{"characters":[{"prompt":"(smile), artist \\\\(name\\\\)"}]}')
        );

        expect(built.posCharCaptions[0].char_caption).toBe("{smile}, artist (name)");
    });

    describe("coordinate placement", () => {
        it("stays off while every character is on NAI's auto center", () => {
            expect(buildNAICharacterPrompts(fromLua('{"characters":[{"prompt":"a"}]}')).useCoords).toBe(false);
        });

        it("turns on as soon as one character is actually placed", () => {
            const built = buildNAICharacterPrompts(
                fromLua('{"characters":[{"prompt":"1girl","x":0.3,"y":0.5},{"prompt":"1boy","x":0.7,"y":0.5}]}')
            );

            expect(built.useCoords).toBe(true);
            expect(built.posCharCaptions.map((c) => c.centers[0])).toEqual([
                { x: 0.3, y: 0.5 },
                { x: 0.7, y: 0.5 },
            ]);
        });

        it("clamps centers into NAI's 0~0.9 range", () => {
            const built = buildNAICharacterPrompts(
                fromLua('{"characters":[{"prompt":"a","x":1,"y":-5}]}')
            );

            expect(built.posCharCaptions[0].centers[0]).toEqual({ x: 0.9, y: 0 });
        });

        it("honours an explicit use_coords over the auto-detection", () => {
            expect(buildNAICharacterPrompts(fromLua('{"use_coords":true,"characters":[{"prompt":"a"}]}')).useCoords).toBe(true);
            expect(buildNAICharacterPrompts(fromLua('{"use_coords":false,"characters":[{"prompt":"a","x":0.3}]}')).useCoords).toBe(false);
        });
    });

    describe("malformed options", () => {
        it("treats an empty Lua table, which arrives as {}, as no characters", () => {
            expect(buildNAICharacterPrompts(fromLua('{"characters":{}}'))).toEqual(buildNAICharacterPrompts());
        });

        it("ignores a non-boolean use_coords instead of treating it as truthy", () => {
            // "false" is a truthy string, so a plain ?? would enable coordinates here
            expect(buildNAICharacterPrompts(fromLua('{"use_coords":"false","characters":[{"prompt":"a"}]}')).useCoords).toBe(false);
        });

        it("falls back to the auto center for non-numeric positions", () => {
            const built = buildNAICharacterPrompts(
                fromLua('{"characters":[{"prompt":"a","x":"0.3","y":null}]}')
            );

            expect(built.posCharCaptions[0].centers[0]).toEqual({ x: 0, y: 0 });
            expect(built.useCoords).toBe(false);
        });

        it("treats a missing prompt as an empty caption", () => {
            const built = buildNAICharacterPrompts(fromLua('{"characters":[null]}'));

            expect(built.posCharCaptions).toEqual([{ char_caption: "", centers: [{ x: 0, y: 0 }] }]);
        });
    });
});

describe("normalizeNAICharacterList", () => {
    it("reads a missing value, a list, and an empty Lua table", () => {
        expect(normalizeNAICharacterList(undefined)).toEqual([]);
        expect(normalizeNAICharacterList([{ prompt: "a" }])).toEqual([{ prompt: "a" }]);
        expect(normalizeNAICharacterList({})).toEqual([]);
    });

    it("reads a Lua table with holes or named keys as a list of its integer keys in order", () => {
        // { {prompt='a'}, nil, {prompt='c'} } and { {prompt='a'}, foo='bar' } arrive like this
        expect(normalizeNAICharacterList({ "1": { prompt: "a" }, "3": { prompt: "c" } })).toEqual([{ prompt: "a" }, { prompt: "c" }]);
        expect(normalizeNAICharacterList({ "1": { prompt: "a" }, foo: "bar" })).toEqual([{ prompt: "a" }]);
        expect(normalizeNAICharacterList({ "10": { prompt: "j" }, "2": { prompt: "b" }, "0": { prompt: "z" } }))
            .toEqual([{ prompt: "z" }, { prompt: "b" }, { prompt: "j" }]);
        expect(normalizeNAICharacterList({ "1.5": { prompt: "x" }, "01": { prompt: "y" } })).toEqual([]);
    });

    it("reads a plain string entry as that character's prompt, in a list or a table with holes", () => {
        // { "1girl", "1boy" } and { "1girl", nil, { prompt = "c" } } arrive like this
        expect(normalizeNAICharacterList(["1girl", "1boy"])).toEqual([{ prompt: "1girl" }, { prompt: "1boy" }]);
        expect(normalizeNAICharacterList({ "1": "1girl", "3": { prompt: "c" }, foo: "bar" })).toEqual([{ prompt: "1girl" }, { prompt: "c" }]);
    });

    it("returns null for values that are not tables", () => {
        expect(normalizeNAICharacterList("abc")).toBeNull();
        expect(normalizeNAICharacterList(5)).toBeNull();
        expect(normalizeNAICharacterList(null)).toBeNull();
    });
});

describe("naiCharactersToIllustrationPrompt", () => {
    const characters = (json: string) => normalizeNAICharacterList(JSON.parse(json)) ?? [];

    it("passes nothing without characters", () => {
        expect(naiCharactersToIllustrationPrompt("base", "neg", [])).toBeUndefined();
    });

    it("maps prompts onto the nai-v4-characters layout with parallel string fields", () => {
        expect(naiCharactersToIllustrationPrompt("(base)", "lowres",
            characters('[{"prompt":"(smile), artist \\\\(name\\\\)","negative":"blurry"},{"prompt":"1boy"},"1girl (wink)",null,{"prompt":5}]'),
        )).toEqual({
            schemaVersion: 1,
            layout: "nai-v4-characters",
            basePositive: "(base)",
            baseNegative: "lowres",
            characterPositives: ["{smile}, artist (name)", "1boy", "1girl {wink}", "", ""],
            characterNegatives: ["blurry", "", "", "", ""],
            characterCenters: [null, null, null, null, null],
        });
    });

    it("places a character only when it has a center off NAI's automatic (0, 0)", () => {
        const built = naiCharactersToIllustrationPrompt("b", "", characters('[{"prompt":"a","x":0.3,"y":0.5},{"prompt":"b"},{"prompt":"c","x":2,"y":-1}]'));
        expect(built?.characterCenters).toEqual([{ x: 0.3, y: 0.5 }, null, { x: 0.9, y: 0 }]);
    });

    it("honours an explicit use_coords both ways and ignores a non-boolean one", () => {
        const list = characters('[{"prompt":"a","x":0.3},{"prompt":"b"}]');
        expect(naiCharactersToIllustrationPrompt("b", "", list, false)?.characterCenters).toEqual([null, null]);
        expect(naiCharactersToIllustrationPrompt("b", "", list, true)?.characterCenters).toEqual([{ x: 0.3, y: 0 }, { x: 0, y: 0 }]);
        expect(naiCharactersToIllustrationPrompt("b", "", list, "false")?.characterCenters).toEqual([{ x: 0.3, y: 0 }, null]);
    });
});
