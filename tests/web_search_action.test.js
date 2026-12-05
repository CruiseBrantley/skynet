jest.mock("../logger")
jest.mock("../util/ollama")
jest.mock("../util/puppeteerSearch")
jest.mock("wikipedia")
jest.mock("axios")

const webSearch = require("../util/actions/web_search")
const { queryOllama } = require("../util/ollama")
const puppeteerSearch = require("../util/puppeteerSearch")
const wiki = require("wikipedia")
const axios = require("axios")

describe("actions/web_search", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    process.env.GEMINI_API_KEY = "test-key"
    process.env.GEMINI_MODEL = "gemini-3.7-flash"
    delete process.env.SEARXNG_URL
  })

  test("uses SearXNG as primary fast backend and skips Puppeteer and redundant distillation for compact results", async () => {
    process.env.SEARXNG_URL = "http://192.168.50.60:8080"
    wiki.search.mockResolvedValue({ results: [] })
    axios.get.mockImplementation(async (url) => {
      if (url.includes("/search")) {
        return {
          data: {
            answers: ["RTX 5090 launched January 30, 2025."],
            infoboxes: [{ infobox: "GeForce RTX 5090", content: "32 GB GDDR7, 21760 CUDA cores" }],
            results: [
              { title: "Nvidia RTX 5090 Specs", url: "https://nvidia.com/rtx-5090", content: "32GB GDDR7 VRAM and Blackwell architecture." }
            ]
          }
        }
      }
      return { data: "<html><body><article><p>RTX 5090 full review and specifications.</p></article></body></html>" }
    })

    const result = await webSearch.execute(null, null, {
      query: "Nvidia RTX 5090 specs release date"
    })

    expect(axios.get).toHaveBeenCalledWith(
      "http://192.168.50.60:8080/search",
      expect.objectContaining({
        params: expect.objectContaining({ q: "Nvidia RTX 5090 specs release date", format: "json" })
      })
    )
    expect(puppeteerSearch.performSearch).not.toHaveBeenCalled()
    expect(queryOllama).not.toHaveBeenCalled()
    expect(result).toContain("[SYSTEM: WEB SEARCH RESULTS]")
    expect(result).toContain("32 GB GDDR7")
    expect(result).toContain("Blackwell")
  })

  test("falls back to Puppeteer when SearXNG fails and distills when requested", async () => {
    process.env.SEARXNG_URL = "http://192.168.50.60:8080"
    wiki.search.mockResolvedValue({ results: [] })
    axios.get.mockImplementation(async (url) => {
      if (url.includes("/search")) throw new Error("ECONNREFUSED")
      return {
        data: "<html><body><article><p>Detailed anime guide: Frieren S2 airs on Fridays. Solo Leveling S2 streams on Crunchyroll.</p></article></body></html>"
      }
    })
    puppeteerSearch.performSearch.mockResolvedValue([
      { title: "Top Anime Summer 2026", snippet: "Top anime include Frieren S2 and Solo Leveling S2.", link: "https://anime.com/top" },
      { title: "Crunchyroll Season Lineup", snippet: "Crunchyroll announces summer anime streaming lineup.", link: "https://crunchyroll.com/summer" }
    ])
    queryOllama.mockResolvedValue({
      response: "1. Frieren Season 2 - Top rated summer 2026 anime\n2. Solo Leveling Season 2 - Most streamed on Crunchyroll"
    })

    const result = await webSearch.execute(null, null, {
      query: "Most popular anime streaming this season",
      distill: true
    })

    expect(puppeteerSearch.performSearch).toHaveBeenCalledWith("Most popular anime streaming this season")
    expect(queryOllama).toHaveBeenCalledWith("/api/generate", expect.objectContaining({
      prompt: expect.stringContaining("Top anime include")
    }))
    expect(result).toContain("Distilled Knowledge")
    expect(result).toContain("Frieren")
  })

  test("falls back to Google Grounding if Puppeteer and Wikipedia return no results", async () => {
    puppeteerSearch.performSearch.mockResolvedValue([])
    wiki.search.mockResolvedValue({ results: [] })
    axios.post.mockResolvedValue({
      data: {
        candidates: [{
          content: { parts: [{ text: "Live weather in Dallas is 82°F and sunny." }] },
          groundingMetadata: {
            groundingChunks: [{ web: { uri: "https://weather.com", title: "The Weather Channel" } }]
          }
        }]
      }
    })

    const result = await webSearch.execute(null, null, {
      query: "weather Dallas TX today"
    })

    expect(axios.post).toHaveBeenCalledWith(
      expect.stringContaining("gemini-3.7-flash"),
      expect.anything(),
      expect.anything()
    )
    expect(result).toContain("Google Grounding")
    expect(result).toContain("82°F")
  })
})
