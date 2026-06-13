# Use a lightweight Node.js LTS image
FROM node:18-alpine

# Set the working directory inside the container
WORKDIR /app

# Copy package files and install production dependencies
COPY package*.json ./
RUN npm install express cors neo4j-driver --production

# Copy the server code and frontend assets
COPY server.js .
COPY public/ ./public/

# Expose the default Express port
EXPOSE 3000

# Set environment variables with defaults (can be overridden at runtime)
ENV PORT=3000
ENV NEO4J_URI=bolt://neo4j:7687
ENV NEO4J_USER=neo4j
ENV NEO4J_PASSWORD=helloworld

# Start the application
CMD ["node", "server.js"]
