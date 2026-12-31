import app from "./index.ts";

const port = Number(process.env.PORT ?? 3000);
app.listen(port, (error) => {
  if (error) {
    throw error;
  }
  console.info(`Chat SDK listening on port ${port}`);
});
