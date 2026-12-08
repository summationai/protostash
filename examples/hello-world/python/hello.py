"""Build a HelloRequest, serialize it, and read it back. A message round trip needs no server."""

from greet.v1 import greet_pb2, greet_pb2_grpc

request = greet_pb2.HelloRequest(name="world")
data = request.SerializeToString()
print(f"{len(data)} bytes: {data.hex()}")

decoded = greet_pb2.HelloRequest.FromString(data)
print(f"decoded: name={decoded.name!r}")

# The gRPC stubs come from the grpc-python package; a client would be GreetServiceStub(grpc.insecure_channel(...)).
print(f"stub: {greet_pb2_grpc.GreetServiceStub.__name__}")
