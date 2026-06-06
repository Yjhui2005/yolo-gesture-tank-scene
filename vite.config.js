import { defineConfig } from "vite";

export default defineConfig({
  base: process.env.VITE_BASE || "/",
  optimizeDeps: {
    include: ["@mediapipe/tasks-vision"],
  },
  server: {
    host: "0.0.0.0",
  },
  preview: {
    host: "0.0.0.0",
  },
});
