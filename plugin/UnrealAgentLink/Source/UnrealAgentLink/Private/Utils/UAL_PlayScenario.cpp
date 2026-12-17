#include "UAL_PlayScenario.h"

#include "UAL_InputCommands.h"
#include "UAL_PieBotCommands.h"
#include "UAL_CommandUtils.h"
#include "NavigationPath.h"
#include "NavigationSystem.h"
#include "Components/SceneComponent.h"
#include "Components/TextBlock.h"
#include "EngineUtils.h"
#include "GameFramework/GameModeBase.h"
#include "GameFramework/Pawn.h"
#include "GameFramework/PawnMovementComponent.h"
#include "GameFramework/PlayerController.h"
#include "UObject/UnrealType.h"

namespace
{
TSharedPtr<FJsonValue> ReadObservedValue(AActor* Actor, const FString& Path)
{
	// Only a direct property, component or text widget owned by the target.
	// Do not traverse arbitrary object references or invoke Blueprint getters.
	FString Part, Field;
	if (Path.Split(TEXT("."), &Part, &Field))
	{
		UObject* Object = nullptr;
		if (FObjectPropertyBase* Prop = FindFProperty<FObjectPropertyBase>(Actor->GetClass(), FName(*Part)))
		{
			Object = Prop->GetObjectPropertyValue_InContainer(Actor);
		}
		if (!Object)
		{
			for (UActorComponent* Component : Actor->GetComponents())
			{
				if (Component && Component->GetFName() == FName(*Part)) { Object = Component; break; }
			}
		}
		if (IsValid(Object) && Object->IsIn(Actor))
		{
			if (USceneComponent* Component = Cast<USceneComponent>(Object))
			{
				if (Field == TEXT("visible")) return MakeShared<FJsonValueBoolean>(Component->IsVisible());
				if (Field == TEXT("yaw")) return MakeShared<FJsonValueNumber>(Component->GetRelativeRotation().Yaw);
				if (Field == TEXT("pitch")) return MakeShared<FJsonValueNumber>(Component->GetRelativeRotation().Pitch);
				if (Field == TEXT("roll")) return MakeShared<FJsonValueNumber>(Component->GetRelativeRotation().Roll);
			}
			if (UTextBlock* Label = Cast<UTextBlock>(Object))
			{
				if (Field == TEXT("text")) return MakeShared<FJsonValueString>(Label->GetText().ToString().Left(128));
			}
		}
	}
	else
	{
		if (Path == TEXT("yaw")) return MakeShared<FJsonValueNumber>(Actor->GetActorRotation().Yaw);
		if (Path == TEXT("hidden")) return MakeShared<FJsonValueBoolean>(Actor->IsHidden());
		FProperty* Prop = FindFProperty<FProperty>(Actor->GetClass(), FName(*Path));
		if (Prop && Prop->HasAnyPropertyFlags(CPF_Edit | CPF_BlueprintVisible))
		{
			const void* Value = Prop->ContainerPtrToValuePtr<void>(Actor);
			if (FBoolProperty* Bool = CastField<FBoolProperty>(Prop))
				return MakeShared<FJsonValueBoolean>(Bool->GetPropertyValue(Value));
			if (FNumericProperty* Number = CastField<FNumericProperty>(Prop))
				return MakeShared<FJsonValueNumber>(Number->IsFloatingPoint()
					? Number->GetFloatingPointPropertyValue(Value) : double(Number->GetSignedIntPropertyValue(Value)));
			if (FStrProperty* String = CastField<FStrProperty>(Prop))
				return MakeShared<FJsonValueString>(String->GetPropertyValue(Value).Left(128));
			if (FTextProperty* Text = CastField<FTextProperty>(Prop))
				return MakeShared<FJsonValueString>(Text->GetPropertyValue(Value).ToString().Left(128));
		}
	}
	return MakeShared<FJsonValueNull>();
}
}

bool FUAL_PlayScenario::Parse(const FJsonObject& Data)
{
	if (Data.TryGetBoolField(TEXT("explore"), bExplore) && bExplore)
	{
		FString Key;
		Data.TryGetStringField(TEXT("match"), Filter);
		Data.TryGetStringField(TEXT("watch_actor"), WatchActor);
		Data.TryGetNumberField(TEXT("settle_seconds"), SettleSeconds);
		if (WatchActor.Len() > 128 || SettleSeconds < 0.1 || SettleSeconds > 3) return false;
		if (Data.HasField(TEXT("route")))
		{
			if (!Data.TryGetStringArrayField(TEXT("route"), Targets) || Targets.IsEmpty() ||
				Targets.Num() > 48 || !Filter.IsEmpty() || Data.HasField(TEXT("limit"))) return false;
			for (const FString& Name : Targets) if (Name.IsEmpty() || Name.Len() > 128) return false;
			Limit = Discovered = Targets.Num();
		}
		Data.TryGetStringArrayField(TEXT("watch"), Watch);
		Data.TryGetNumberField(TEXT("limit"), Limit);
		Data.TryGetNumberField(TEXT("radius_cm"), RadiusCm);
		if (Data.TryGetStringField(TEXT("key"), Key) && !Key.IsEmpty())
		{
			UseKey = FKey(FName(*Key));
			if (!UseKey.IsValid()) return false;
		}
		return Filter.Len() <= 80 && Limit >= 1 && Limit <= 48 && Watch.Num() <= 8
			&& RadiusCm >= 10 && RadiusCm <= 400 && !Data.HasField(TEXT("steps"));
	}
	const TArray<TSharedPtr<FJsonValue>>* Actions = nullptr;
	if (!Data.TryGetStringArrayField(TEXT("targets"), Targets) || Targets.Num() < 1 || Targets.Num() > 16 ||
		!Data.TryGetStringArrayField(TEXT("watch"), Watch) || Watch.Num() < 1 || Watch.Num() > 8 ||
		!Data.TryGetArrayField(TEXT("steps"), Actions) || Actions->Num() < 1 || Actions->Num() > 8 ||
		Actions->Num() * Targets.Num() > 96) return false;
	for (const FString& Name : Targets) if (Name.IsEmpty() || Name.Len() > 128) return false;
	for (const FString& Path : Watch) if (Path.IsEmpty() || Path.Len() > 96) return false;
	for (const auto& Item : *Actions)
	{
		const TSharedPtr<FJsonObject>* Ptr = nullptr;
		if (!Item->TryGetObject(Ptr)) return false;
		const FJsonObject& Action = **Ptr;
		FStep& Step = Steps.AddDefaulted_GetRef();
		Action.TryGetNumberField(TEXT("wait_frames"), Step.Wait);
		Action.TryGetNumberField(TEXT("hold_frames"), Step.Hold);
		Action.TryGetBoolField(TEXT("frame"), Step.bFrame);
		if (Step.Wait < 1 || Step.Wait > 120 || Step.Hold < 1 || Step.Hold > 120) return false;
		if (Action.HasField(TEXT("offset")))
		{
			const TArray<TSharedPtr<FJsonValue>>* V = nullptr;
			if (!Action.TryGetArrayField(TEXT("offset"), V) || V->Num() != 3) return false;
			FVector Location;
			for (int32 I = 0; I < 3; ++I)
			{
				double Number;
				if (!(*V)[I]->TryGetNumber(Number) || !FMath::IsFinite(Number) || FMath::Abs(Number) > 100000) return false;
				Location[I] = Number;
			}
			Step.Offset = Location;
		}
		if (Action.HasField(TEXT("walk_to_cm")) && (!Action.TryGetNumberField(TEXT("walk_to_cm"), Step.Radius)
			|| Step.Radius < 1 || Step.Radius > 100000)) return false;
		if (Action.HasField(TEXT("key")))
		{
			FString Key;
			if (!Action.TryGetStringField(TEXT("key"), Key) || Key.Len() > 64) return false;
			Step.Key = FKey(FName(*Key));
			if (!Step.Key.IsValid()) return false;
		}
		if (int32(Step.Offset.IsSet()) + int32(Step.Radius > 0) + int32(Step.Key.IsValid()) > 1) return false;
	}
	return true;
}

void FUAL_PlayScenario::ReleaseKey()
{
	if (KeyWorld.IsValid()) FUAL_InputCommands::SendPlayKey(KeyWorld.Get(), HeldKey, IE_Released);
	KeyWorld.Reset();
}

void FUAL_PlayScenario::Tick(UWorld* World, TFunctionRef<void()> Capture)
{
	if (Done() || !World || World->WorldType != EWorldType::PIE ||
		World->GetTimeSeconds() < 0.4 || World->GetTimeSeconds() <= LastTime) return;
	LastTime = World->GetTimeSeconds();
	APlayerController* PC = World->GetFirstPlayerController();
	APawn* Pawn = PC ? PC->GetPawn() : nullptr;
	if (!Pawn) return;
	if (bExplore) { Explore(World, PC, Pawn); return; }
	const FString& Name = Targets[TargetIndex];
	const FStep& Step = Steps[StepIndex];
	if (StepIndex == 0 && Ticks == 0)
	{
		for (TActorIterator<AActor> It(World); It; ++It)
		{
			if (It->GetActorLabel(false) != Name && It->GetName() != Name) continue;
			if (Target.IsValid()) { Error = TEXT("Ambiguous PIE actor: ") + Name; return; }
			Target = *It;
		}
		if (!Target.IsValid()) { Error = TEXT("Missing PIE actor: ") + Name; return; }
	}
	if (Step.Key.IsValid() && Ticks > 0 && Ticks <= Step.Hold)
	{
		// Non-consuming bindings still receive the key. Verify player input
		// separately from the viewport's handled return value.
		bPlayerInput |= PC->WasInputKeyJustPressed(Step.Key) || PC->IsInputKeyDown(Step.Key);
		if (Ticks == Step.Hold) ReleaseKey();
	}
	if (!Target.IsValid() || Target->GetWorld() != World)
	{
		Error = TEXT("PIE target disappeared: ") + Name;
		return;
	}
	const FVector Goal = Target->GetActorLocation();
	if (Ticks++ == 0)
	{
		if (Step.Offset.IsSet())
		{
			if (UPawnMovementComponent* Move = Pawn->GetMovementComponent()) Move->StopMovementImmediately();
			if (!Pawn->SetActorLocation(Goal + Step.Offset.GetValue(), false, nullptr, ETeleportType::TeleportPhysics))
			{
				Error = TEXT("Failed to position player near ") + Name;
				return;
			}
			PC->SetControlRotation(FRotator(0, (Goal - Pawn->GetActorLocation()).Rotation().Yaw, 0));
		}
		if (Step.Key.IsValid())
		{
			bPlayerInput = false;
			KeyWorld = World;
			HeldKey = Step.Key;
			bAccepted = FUAL_InputCommands::SendPlayKey(World, Step.Key, IE_Pressed);
		}
		return;
	}
	if (Step.Key.IsValid() && Ticks <= Step.Hold + 1) return;
	if (Step.Radius > 0)
	{
		const FVector Direction = Goal - Pawn->GetActorLocation();
		if (Ticks > 240) { Error = TEXT("Could not approach ") + Name; return; }
		if (Direction.Size2D() > Step.Radius)
		{
			PC->SetControlRotation(FRotator(0, Direction.Rotation().Yaw, 0));
			Pawn->AddMovementInput(Direction.GetSafeNormal2D());
			Settle = 0;
			return;
		}
	}
	if (++Settle < Step.Wait) return;
	TSharedPtr<FJsonObject> Row = MakeShared<FJsonObject>();
	Row->SetStringField(TEXT("target"), Name);
	Row->SetNumberField(TEXT("step"), StepIndex);
	Row->SetNumberField(TEXT("time"), FMath::RoundToDouble(LastTime * 100) / 100);
	const FVector Position = Pawn->GetActorLocation();
	Row->SetNumberField(TEXT("distance_xy"), FMath::RoundToDouble(FVector::Dist2D(Position, Goal) * 10) / 10);
	TArray<TSharedPtr<FJsonValue>> XYZ;
	for (int32 I = 0; I < 3; ++I) XYZ.Add(MakeShared<FJsonValueNumber>(FMath::RoundToDouble(Position[I])));
	Row->SetArrayField(TEXT("player"), XYZ);
	if (Step.Key.IsValid())
	{
		Row->SetStringField(TEXT("key"), Step.Key.ToString());
		Row->SetBoolField(TEXT("viewport_handled"), bAccepted);
		Row->SetBoolField(TEXT("player_input"), bPlayerInput);
	}
	TSharedPtr<FJsonObject> Values = MakeShared<FJsonObject>();
	for (const FString& Path : Watch) Values->SetField(Path, ReadObservedValue(Target.Get(), Path));
	Row->SetObjectField(TEXT("values"), Values);
	Samples.Add(MakeShared<FJsonValueObject>(Row));
	if (Step.bFrame && TargetIndex == 0) Capture();
	Ticks = Settle = 0;
	if (++StepIndex == Steps.Num())
	{
		++TargetIndex;
		Target.Reset();
		StepIndex = 0;
	}
}

TSharedPtr<FJsonObject> FUAL_PlayScenario::Report() const
{
	TSharedPtr<FJsonObject> Out = MakeShared<FJsonObject>();
	Out->SetArrayField(TEXT("samples"), Samples);
	if (bExplore)
	{
		if (Spawn) Out->SetObjectField(TEXT("spawn"), Spawn);
		if (!Targets.IsEmpty()) Out->SetBoolField(TEXT("ordered"), true);
		if (!Error.IsEmpty()) Out->SetStringField(TEXT("error"), Error);
		Out->SetNumberField(TEXT("discovered"), Discovered);
		Out->SetBoolField(TEXT("complete"), bFinished && Discovered == Samples.Num());
		if (Visit) Out->SetObjectField(TEXT("interrupted"), Visit);
		return Out;
	}
	Out->SetBoolField(TEXT("complete"), TargetIndex == Targets.Num() && Error.IsEmpty());
	if (!Error.IsEmpty()) Out->SetStringField(TEXT("error"), Error);
	else if (!Done()) Out->SetStringField(TEXT("error"), TEXT("PIE ended before all steps ran. Check possession, duration and target reachability."));
	return Out;
}

// Sample the same safe property subset as explicit scenarios. Add component
// transforms so an unknown interaction can be investigated without a probe.
TSharedPtr<FJsonObject> FUAL_PlayScenario::Observe(AActor* Actor) const
{
	TSharedPtr<FJsonObject> Values = MakeShared<FJsonObject>();
	AActor* Source = WatchActor.IsEmpty() ? Actor : Observer.Get();
	for (const FString& Field : Watch)
	{
		if (Source) Values->SetField(Field, ReadObservedValue(Source, Field));
		else Values->SetField(Field, MakeShared<FJsonValueNull>());
	}
	if (!WatchActor.IsEmpty()) return Values;
	for (UActorComponent* C : Actor->GetComponents())
	{
		USceneComponent* Scene = Cast<USceneComponent>(C);
		if (!Scene || !Scene->IsRegistered() || Scene->Mobility != EComponentMobility::Movable) continue;
		if (Values->Values.Num() >= 56) break;
		const FString Prefix = Scene->GetName() + TEXT(".");
		const FRotator R = Scene->GetRelativeRotation();
		Values->SetNumberField(Prefix + TEXT("yaw"), R.Yaw);
		Values->SetNumberField(Prefix + TEXT("pitch"), R.Pitch);
		Values->SetNumberField(Prefix + TEXT("roll"), R.Roll);
		Values->SetBoolField(Prefix + TEXT("visible"), Scene->IsVisible());
		const FVector P = Scene->GetRelativeLocation();
		Values->SetNumberField(Prefix + TEXT("x"), P.X);
		Values->SetNumberField(Prefix + TEXT("y"), P.Y);
		Values->SetNumberField(Prefix + TEXT("z"), P.Z);
	}
	return Values;
}

void FUAL_PlayScenario::FinishVisit(const FString& Status)
{
	ReleaseKey();
	if (!Targets.IsEmpty() && Status != TEXT("reached"))
		Error = TEXT("Route stopped at ") + Targets[Samples.Num()] + TEXT(": ") + Status;
	Visit->SetStringField(TEXT("status"), Status);
	Samples.Add(MakeShared<FJsonValueObject>(Visit));
	Visit.Reset();
	Target.Reset();
	Route.Reset();
	Waypoint = StepIndex = Ticks = Retries = 0;
}

void FUAL_PlayScenario::Explore(UWorld* World, APlayerController* PC, APawn* Pawn)
{
	const FVector Here = Pawn->GetActorLocation();
	const UPawnMovementComponent* Movement = Pawn->GetMovementComponent();
	const float Speed = Movement ? Movement->GetMaxSpeed() : 600.f;
	if (!Spawn) Spawn = UAL_CommandUtils::MakeVectorJson(Here);
	if (!Visit)
	{
		if (Samples.Num() >= Limit) { bFinished = true; return; }
		if (!WatchActor.IsEmpty() && !Observer.IsValid())
		{
			if (WatchActor == TEXT("$player")) Observer = Pawn;
			else if (WatchActor == TEXT("$gameMode")) Observer = World->GetAuthGameMode();
			else for (TActorIterator<AActor> It(World); It; ++It)
			{
				if (It->GetActorLabel(false) != WatchActor && It->GetName() != WatchActor &&
					!It->ActorHasTag(FName(*WatchActor))) continue;
				if (Observer.IsValid()) { Error = TEXT("Ambiguous watch_actor: ") + WatchActor; return; }
				Observer = *It;
			}
			if (!Observer.IsValid()) { Error = TEXT("Missing watch_actor: ") + WatchActor; return; }
		}
		// Rescan after each visit so spawned objects and streamed actors can join the tour.
		double Nearest = TNumericLimits<double>::Max();
		int32 Remaining = 0;
		for (TActorIterator<AActor> It(World); It; ++It)
		{
			AActor* A = *It;
			if (!Targets.IsEmpty())
			{
				const FString& Name = Targets[Samples.Num()];
				if (A == Pawn || (A->GetActorLabel(false) != Name && A->GetName() != Name &&
					!A->ActorHasTag(FName(*Name)))) continue;
				if (Target.IsValid()) { Error = TEXT("Ambiguous route target: ") + Name; return; }
				Target = A;
				continue;
			}
			if (Visited.Contains(A) || !FUAL_PieBotCommands::IsCandidate(A, Pawn)) continue;
			FString Description = A->GetActorLabel(false) + TEXT(" ") + A->GetClass()->GetName();
			for (const FName Tag : A->Tags) Description += TEXT(" ") + Tag.ToString();
			if (!Filter.IsEmpty())
			{
				if (!Description.Contains(Filter)) continue;
			}
			else
			{
				bool bLikely = A->InputComponent != nullptr;
				for (const TCHAR* Hint : { TEXT("Door"), TEXT("Interact"), TEXT("Switch"), TEXT("Button"), TEXT("Lever"),
					TEXT("Trigger"), TEXT("Pickup"), TEXT("Coin"), TEXT("Key"), TEXT("Chest"), TEXT("Portal"), TEXT("Checkpoint"),
					TEXT("门"), TEXT("交互"), TEXT("开关"), TEXT("拾取"), TEXT("金币"), TEXT("钥匙") })
					if (Description.Contains(Hint)) { bLikely = true; break; }
				if (!bLikely && !A->FindFunction(TEXT("Interact")) && !A->FindFunction(TEXT("Use"))) continue;
			}
			++Remaining;
			const double Distance = FVector::DistSquared(Here, A->GetActorLocation());
			if (Distance < Nearest) { Target = A; Nearest = Distance; }
		}
		Discovered = FMath::Max(Discovered, Samples.Num() + Remaining);
		if (!Target.IsValid())
		{
			if (!Targets.IsEmpty()) Error = TEXT("Missing route target: ") + Targets[Samples.Num()];
			else bFinished = true;
			return;
		}
		Visited.Add(Target);
		const FVector Goal = Target->GetActorLocation();
		// Approach a usable side of the object instead of aiming at a solid
		// pivot. Always measure actual reach against the actor itself below.
		const FVector Normal = Target->GetActorForwardVector().GetSafeNormal2D();
		const double Side = FVector::DotProduct((Here - Goal).GetSafeNormal2D(), Normal) < -0.25 ? -1.0 : 1.0;
		const FVector Approach = Goal + Normal * (Side * RadiusCm * 0.60);
		Visit = MakeShared<FJsonObject>();
		if (!Targets.IsEmpty()) Visit->SetStringField(TEXT("requested"), Targets[Samples.Num()]);
		if (Observer.IsValid()) Visit->SetStringField(TEXT("observer"), Observer->GetName());
		if (!Watch.IsEmpty()) Visit->SetObjectField(TEXT("departure"), Observe(Target.Get()));
		Visit->SetStringField(TEXT("target"), Target->GetActorLabel());
		Visit->SetStringField(TEXT("name"), Target->GetName());
		Visit->SetStringField(TEXT("class"), Target->GetClass()->GetName());
		Visit->SetObjectField(TEXT("location"), UAL_CommandUtils::MakeVectorJson(Goal));
		Visit->SetObjectField(TEXT("from"), UAL_CommandUtils::MakeVectorJson(Here));
		// A targeted follow-up can start far from the object. Allow travel
		// time plus a detour budget, still bounded by the PIE session.
		LastProgress = LastTime;
		Deadline = LastTime + 12.0 + FVector::Dist2D(Here, Goal) / FMath::Max(Speed, 1.f);
		BestDistance = TNumericLimits<double>::Max();
		UNavigationSystemV1* Nav = FNavigationSystem::GetCurrent<UNavigationSystemV1>(World);
		FNavLocation Projected;
		if (Nav && Nav->GetDefaultNavDataInstance() && Nav->ProjectPointToNavigation(Approach, Projected,
			FVector(RadiusCm, RadiusCm, 250), static_cast<const ANavigationData*>(nullptr)))
		{
			UNavigationPath* Path = UNavigationSystemV1::FindPathToLocationSynchronously(World, Here, Projected.Location, Pawn);
			if (Path && Path->IsValid() && !Path->IsPartial()) Route = Path->PathPoints;
		}
		if (Route.IsEmpty())
		{
			FUAL_PieBotCommands::PlanGrid(World, Pawn, Approach, 150.f, Route);
			Visit->SetStringField(TEXT("route"), TEXT("grid"));
		}
		else Visit->SetStringField(TEXT("route"), TEXT("navmesh"));
		Visit->SetNumberField(TEXT("waypoints"), Route.Num());
	}
	if (!Target.IsValid() || Target->GetWorld() != World) { FinishVisit(TEXT("disappeared")); return; }
	const FVector Delta = Target->GetActorLocation() - Here;
	const double Distance = Delta.Size2D();
	Visit->SetNumberField(TEXT("distance_xy"), Distance);
	Visit->SetObjectField(TEXT("player"), UAL_CommandUtils::MakeVectorJson(Here));
	if (!StepIndex)
	{
		if (Distance > RadiusCm || FMath::Abs(Delta.Z) > 200)
		{
			while (Waypoint < Route.Num() && FVector::Dist2D(Here, Route[Waypoint]) < 45)
			{
				++Waypoint;
				BestDistance = TNumericLimits<double>::Max();
			}
			const FVector Heading = Waypoint < Route.Num() ? Route[Waypoint] - Here : Delta;
			if (Heading.Size2D() + 4 < BestDistance) { LastProgress = LastTime; BestDistance = Heading.Size2D(); }
			if (LastTime - LastProgress > 0.9 && Retries < 2)
			{
				// Dynamic collisions may have moved since planning (a door
				// opening into the route). Try a lateral detour on either side.
				const FVector Sideways = FVector::CrossProduct(Delta.GetSafeNormal2D(), FVector::UpVector);
				const FVector Detour = Here + Sideways * (Retries++ == 0 ? 180.0 : -180.0);
				Route.Reset();
				FUAL_PieBotCommands::PlanGrid(World, Pawn, Detour, 150.f, Route);
				Waypoint = 0;
				LastProgress = LastTime;
				BestDistance = TNumericLimits<double>::Max();
				Visit->SetNumberField(TEXT("detours"), Retries);
				return;
			}
			if (LastTime - LastProgress > 1.5 || LastTime > Deadline)
			{
				FinishVisit(TEXT("blocked"));
				return;
			}
			PC->SetControlRotation(FRotator(0, Heading.Rotation().Yaw, 0));
			// Brake before the last stride, especially at the background
			// editor's low tick rate where one stride can exceed the radius.
			const float Stride = Speed * World->GetDeltaSeconds();
			const float Input = FMath::Clamp(float(Heading.Size2D()) / FMath::Max(Stride * 1.35f, 1.f), 0.15f, 1.f);
			Pawn->AddMovementInput(Heading.GetSafeNormal2D(), Input);
			return;
		}
		PC->SetControlRotation(FRotator(0, Delta.Rotation().Yaw, 0));
		LastProgress = LastTime;
		StepIndex = 1;
		return;
	}
	if (StepIndex == 1)
	{
		// In a background editor one frame can be a third of a second.
		if (LastTime - LastProgress < 0.06) return;
		if (Distance > RadiusCm || FMath::Abs(Delta.Z) > 200)
		{
			if (LastTime > Deadline) { FinishVisit(TEXT("blocked")); return; }
			StepIndex = 0;
			Waypoint = Route.Num();
			return;
		}
		Visit->SetObjectField(TEXT("before"), Observe(Target.Get()));
		if (UseKey.IsValid())
		{
			KeyWorld = World;
			HeldKey = UseKey;
			Visit->SetStringField(TEXT("key"), UseKey.ToString());
			Visit->SetBoolField(TEXT("viewport_handled"), FUAL_InputCommands::SendPlayKey(World, UseKey, IE_Pressed));
		}
		StepIndex = 2;
		LastProgress = LastTime;
		Ticks = 0;
		return;
	}
	if (++Ticks == 1 && UseKey.IsValid())
	{
		Visit->SetBoolField(TEXT("player_input"), PC->WasInputKeyJustPressed(UseKey) || PC->IsInputKeyDown(UseKey));
		ReleaseKey();
	}
	if (Ticks < 2 || LastTime - LastProgress < SettleSeconds) return;
	Visit->SetObjectField(TEXT("after"), Observe(Target.Get()));
	FinishVisit(TEXT("reached"));
}
