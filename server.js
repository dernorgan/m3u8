const { createServer } = require('./src/server');

const PORT = process.env.PORT || 3000;

createServer().server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
