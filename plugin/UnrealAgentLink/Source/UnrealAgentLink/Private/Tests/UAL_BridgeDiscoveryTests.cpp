#include "../Network/UAL_BridgeDiscovery.h"
#include "Misc/AutomationTest.h"

#if WITH_DEV_AUTOMATION_TESTS
IMPLEMENT_SIMPLE_AUTOMATION_TEST(FUALBridgeDiscoveryTest,
	"UnrealAgentLink.Network.BridgeDiscovery",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)

bool FUALBridgeDiscoveryTest::RunTest(const FString& Parameters)
{
	int32 Port = 0;
	uint32 ProcessId = 0;
	TestTrue(TEXT("盒子写的内容能读"), UAL_BridgeDiscovery::Parse(TEXT("{\"port\":51234,\"pid\":4321}"), Port, ProcessId));
	TestEqual(TEXT("端口"), Port, 51234);
	TestEqual(TEXT("进程号"), static_cast<int32>(ProcessId), 4321);

	TestFalse(TEXT("空文件"), UAL_BridgeDiscovery::Parse(TEXT(""), Port, ProcessId));
	TestFalse(TEXT("写到一半"), UAL_BridgeDiscovery::Parse(TEXT("{\"port\":512"), Port, ProcessId));
	TestFalse(TEXT("缺进程号"), UAL_BridgeDiscovery::Parse(TEXT("{\"port\":51234}"), Port, ProcessId));
	TestFalse(TEXT("端口越界"), UAL_BridgeDiscovery::Parse(TEXT("{\"port\":70000,\"pid\":4321}"), Port, ProcessId));
	return true;
}
#endif
