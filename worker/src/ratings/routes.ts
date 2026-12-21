import { Hono } from "hono";
import type { HonoEnv } from "../types";

export const ratingRoutes = new Hono<HonoEnv>();

// Star reviews are gone, but app 1.2.x still calls these: it lists on every item page
// and would show an error without an answer. It prints `message` when a submit fails.
ratingRoutes.get("/ratings/:plugin_id", (c) => c.json({ ratings: [] }));
ratingRoutes.post("/ratings", (c) => c.json({ message: "Star reviews have been removed." }, 410));
