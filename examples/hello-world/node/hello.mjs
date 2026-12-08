// Build a HelloRequest, serialize it, and read it back. A message round trip needs no server.
// Replace <your-app> with your copy's app name.
import { create, fromBinary, toBinary, toJson } from "@bufbuild/protobuf";
import { HelloRequestSchema } from "@buf/<your-app>_hello.bufbuild_es/greet/v1/greet_pb.js";

const request = create(HelloRequestSchema, { name: "world" });
const data = toBinary(HelloRequestSchema, request);
console.log(`${data.length} bytes: ${Buffer.from(data).toString("hex")}`);

const decoded = fromBinary(HelloRequestSchema, data);
console.log("decoded:", JSON.stringify(toJson(HelloRequestSchema, decoded)));
